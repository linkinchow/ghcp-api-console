# 内网接入方案：不开放公网的部署与 LiteLLM 接入

适用：GHCP Proxy 多企业版 `multi-ea1a29e-amd64-r4` 的 Azure 部署（本目录）。本文是 [public-access-design.md](public-access-design.md) 的姊妹篇：那篇讲需要公网时怎么开，本文讲**不开公网时整套怎么工作、LiteLLM 怎么接、要满足哪些前提**。参数的完整说明见 [README](README.md)，部署前向客户收集的信息见 [部署前信息收集清单](../../docs/multi-enterprise-azure-predeploy-checklist.md)。

## 1. 结论

- **内网是模板的默认形态，不需要改模板**。`GHCP_PUBLIC_ACCESS` 不设置时（四个端点开关都是 `false`），不创建 Application Gateway、WAF 策略和公网 IP；所有服务只有集群内地址或 VNet 内的内部负载均衡地址。
- **内网指的是没有入站公网入口，不是不出网**。Proxy、SSO、Login 仍然要经 HTTPS 出站访问 GitHub / GHE.com / Copilot（第 4 节）。
- LiteLLM 访问 Proxy 的方式由 LiteLLM 的位置决定：

| LiteLLM 在哪里 | 模板配置 | LiteLLM 使用的地址（`GHCP_POOL_API_BASE(S)` 与模型 `api_base`） | 模板是否覆盖 |
| --- | --- | --- | --- |
| 同一个 AKS 集群 | `GHCP_LITELLM_NAMESPACE`（及 `GHCP_LITELLM_POD_LABEL`），NetworkPolicy 只放行它 | `http://ghcp-proxy.<namespace>.svc.cluster.local:3000` | 是 |
| 同一 VNet 或对等 VNet 的另一个集群 / 虚拟机 | `GHCP_PROXY_ILB=true`、`GHCP_PROXY_ILB_ALLOWED_CIDRS=<LiteLLM 的来源网段>` | `http://<Proxy 内部负载均衡 IP>:3000`（默认 ILB 子网的 `.6`） | 是 |
| 本地机房、其他 Azure 租户、其他云 | 同上（开 Proxy 内部负载均衡）；**两个网络之间的互联由客户网络团队另行建设**：VPN、ExpressRoute（或对方云的专线）、Private Link Service | 同上，经专线 / VPN 到达内部负载均衡 IP | 只覆盖 Azure 这一侧的内部负载均衡 |

- 四件事要在部署前定下来：LiteLLM 的位置与来源网段（第 3 节）、出站方式（第 4 节）、管理员的访问方式（第 5 节）、**SSO 的最终地址**（第 6 节，配置 GitHub SAML 后再改代价很大）。

## 2. 内网模式的拓扑

```text
                         （无公网入口）                          管理员（VPN / ExpressRoute / 跳板机）
                                                                          │
VNet（新建或复用）─────────────────────────────────────────────────────────┼────────────────────
  snet-ghcp-ilb     SSO :7001（.4）   Console :7004（.5）   [Proxy :3000（.6），GHCP_PROXY_ILB=true 时] ◄── LiteLLM（另一集群 / 经互联）
  snet-ghcp-aks     AKS 节点：Proxy ×N、SSO / Login / Console ×1 ──── NAT Gateway ──► 固定公网出口 IP ──► GitHub / Copilot
                      └─ 同集群的 LiteLLM 直接用 ghcp-proxy.<namespace>.svc.cluster.local:3000
  snet-ghcp-pe      私有终结点：MySQL、Key Vault、ACR（三者都禁用公网）
  snet-ghcp-appgw   内网模式下不使用（子网保留，方便以后打开公网开关）
```

| 组件 | 内网模式下的访问方式 |
| --- | --- |
| Proxy | 默认只有 ClusterIP；`GHCP_PROXY_ILB=true` 时另加内部负载均衡（`components/azure-proxy-ilb`），`loadBalancerSourceRanges` 只放行 `GHCP_PROXY_ILB_ALLOWED_CIDRS` |
| SSO、Console | 各自的内部负载均衡（ILB 子网 `.4`、`.5`，`GHCP_INTERNAL_LB_IPS` 可改），管理员来源只放行 `GHCP_INTERNAL_ALLOWED_CIDRS`（不设置时为 VNet 地址空间；**设置后取代默认值，不是追加**）。SSO 另外始终放行 Pod 网段、AKS 子网和 App GW 子网（Login 经内部负载均衡访问 SSO），Console 始终放行 App GW 子网 |
| Login | 只出站，没有任何入站入口 |
| MySQL、Key Vault、ACR | 私有终结点 + 私有 DNS 区域，禁用公网；镜像经 `az acr import` 在 Azure 侧导入，集群不访问 Docker Hub |
| AKS API Server | 默认公网 API Server（建议用 `GHCP_API_SERVER_AUTHORIZED_IP_RANGES` 限制为运维出口）；需要连管理面也不出公网时用私有集群（`GHCP_PRIVATE_CLUSTER=true`，部署命令必须在 VNet 内执行） |

## 3. LiteLLM 如何访问 Proxy

无论哪种方式，LiteLLM 侧都要：安装身份 Hook（`user_pool_hook.py`），设置 `GHCP_POOL_API_BASE`、`GHCP_POOL_API_BASES`、`GHCP_PROXY_API_KEY`；模型的 `api_base` 与 `GHCP_POOL_API_BASES` 中的地址**完全一致**（只写协议加主机和端口，不带 `/v1`），否则 Hook 认不出这是 GHCP 模型，不会注入 `X-User-Identity`，Proxy 返回 400 `missing_identity_header`。内网链路是 HTTP，**不需要**私有 CA 和 `SSL_CERT_FILE`。

### 3.1 同一个 AKS 集群

- 设置 `GHCP_LITELLM_NAMESPACE`（Pod 标签不是 `app=litellm` 时再设 `GHCP_LITELLM_POD_LABEL`），重新运行 postprovision，NetworkPolicy 只放行这个 namespace 的 LiteLLM Pod 访问 Proxy。
- 复用已有 AKS 的步骤与限制见 README 第 9 节（复用 AKS 必须同时复用它的 VNet；集群没有网络策略引擎时 NetworkPolicy 不生效）。
- 这是最简单、也最安全的方式：Proxy 不出现在任何网络上。

### 3.2 同一 VNet 或对等 VNet

```bash
azd env set GHCP_PROXY_ILB true
azd env set GHCP_PROXY_ILB_ALLOWED_CIDRS <LiteLLM 的来源网段，逗号分隔>
azd hooks run postprovision
```

- 地址：`http://<Proxy 内部负载均衡 IP>:3000`，IP 默认是 ILB 子网的 `.6`，可以用 `GHCP_INTERNAL_LB_IPS` 的 `proxy` 指定。
- **来源网段要填 Proxy 实际看到的源地址**（内部负载均衡使用 `externalTrafficPolicy: Local`，保留源地址）：
  - LiteLLM 在 Azure CNI Overlay / kubenet 集群：Pod 出 VNet 时转换成节点 IP，填 **LiteLLM 节点子网**；
  - LiteLLM 的 Pod 直接使用 VNet 地址（Azure CNI 非 Overlay）或运行在虚拟机上：填 Pod / 虚拟机所在子网；
  - 只填 LiteLLM 用到的网段，不要填整个 VNet，更不能填 `0.0.0.0/0`（渲染脚本会拒绝 `/0`）。原因：Proxy 的推理接口与内部管理接口在同一个端口，四层负载均衡无法按路径过滤，而且 Proxy 信任 LiteLLM 注入的身份头（public-access-design.md 第 4.1 节）。
- 对等 VNet 的地址空间、两边集群的 Pod / Service 网段都不能重叠（README 第 3.2、9 节）。

### 3.3 跨网络：本地机房、其他租户、其他云

Azure 这一侧的配置与 3.2 相同；两个网络之间的互联不在本模板范围内，由客户网络团队建设。常见方式：

| 方式 | 适用 | 要点 |
| --- | --- | --- |
| 站点到站点 VPN（Azure VPN Gateway ↔ 对端 VPN 设备 / 其他云的 VPN 网关） | 本地机房、其他云 | 建设快；带宽和稳定性受公网质量影响。两端都要放行 LiteLLM 来源网段 → Proxy 内部负载均衡 IP 的 TCP 3000。网关放在哪里见表后说明 |
| ExpressRoute（或经运营商与其他云的专线互联） | 对延迟和稳定性要求高、已有专线 | 周期长、成本高。Azure 侧会宣告整个 VNet 网段；对端至少要能路由到 ILB 子网（管理员访问 SSO / Console 也在这个子网） |
| Private Link Service（基于 Proxy 内部负载均衡） | 对端也在 Azure（其他订阅或租户） | 模板**没有**创建 Private Link Service，需要另行配置（例如给 Proxy 内部负载均衡的 Service 加 `service.beta.kubernetes.io/azure-pls-create` 等注解，需要改 overlay，**未验证**）；对端用私有终结点访问。Private Link Service 会把来源地址转换成它所在子网的 NAT IP（用 AKS 注解创建时默认是 ILB 前端子网），该子网要关闭 `privateLinkServiceNetworkPolicies`，`GHCP_PROXY_ILB_ALLOWED_CIDRS` 要填这个 NAT 子网 |

跨网络时还要注意：

- **来源地址**：VPN / 专线通常保留源地址，填 LiteLLM 侧真实的出站地址段：对端 Kubernetes 的 Pod 经节点 SNAT 时填节点网段，Pod 直接使用 VPC 地址时填 Pod 所在网段；LiteLLM 以 Docker（bridge 网络）运行在主机上时，源地址是主机 IP。如果对端在出 VPN 前又做了 SNAT，填 SNAT 后的地址。上线前在 LiteLLM 所在环境执行 `curl -s -o /dev/null -w '%{http_code}\n' --max-time 10 http://<ILB IP>:3000/v1/models`：不带 key 应返回 401（说明网络和来源放行都已打通）。超时有两种可能：路由 / 防火墙不通，或来源地址不在 `GHCP_PROXY_ILB_ALLOWED_CIDRS` 中（负载均衡的来源过滤和 NetworkPolicy 都是静默丢包，同样表现为超时）。先从 VNet 内一台在放行网段里的机器测同一地址，能通就说明 Azure 侧没问题，再查互联路由和实际源地址。
- **VPN / ExpressRoute 网关放在哪里**：不要手工往模板新建的 VNet 里加 `GatewaySubnet` 或新的地址空间。模板以内联方式声明 VNet 的地址空间和四个子网，下一次 `azd provision` 会按模板重写 VNet，删除手工加的子网时报 `InUseSubnetCannotBeDeleted`，之后每次 provision 都会失败。做法一（推荐）：网关放在 hub VNet，与本 VNet 对等（hub 侧开启 gateway transit，本侧使用远程网关）。做法二：客户预先建好带 `GatewaySubnet` 的 VNet，部署走复用 VNet 的路径（`GHCP_EXISTING_VNET_*`，README 第 9 节；这时不能 `azd down`）。手工创建的 VNet 对等在模板重新部署 VNet 后是否保留**尚未验证**，上线前应实测一次 provision。
- **不要经 VPN 下发默认路由**：对端经 BGP 宣告 `0.0.0.0/0`（强制隧道）时，这条路由会覆盖 NAT Gateway，GitHub / Copilot 流量改从客户网络出去，出口 IP 和 GitHub 企业的 IP 允许列表都会变，对端防火墙还要放行第 4 节的地址。要么请网络团队不要宣告默认路由，要么按第 4 节“经客户防火墙出站”规划。
- **路由与 DNS**：LiteLLM 直接用 IP 访问时不需要 DNS；想用名字访问时，在 LiteLLM 侧的 DNS 中加一条指向 ILB IP 的记录。
- **网络中间设备的空闲超时**：VPN 网关、防火墙、NAT 设备的 TCP 空闲超时都要不小于 15 分钟（第 8 节）。
- **只能走公网时**才考虑 `publicAccess.proxy`（App GW + 来源白名单 + 私有 CA），见 public-access-design.md 第 4.3 节。它比内网互联多了公网暴露面，也多了证书和 hosts 配置。

## 4. 出站要求

内网模式下没有入站公网入口，但以下出站必须可达（HTTPS 443，[新部署指南](../../docs/multi-enterprise-new-deployment-guide.md)第 2.2 节）：

| 服务 | github.com 企业 | GHE.com 企业 |
| --- | --- | --- |
| Login（无头浏览器） | `github.com` | `<子域>.ghe.com`、`auth.ghe.com` |
| SSO（SCIM、席位） | `api.github.com` | `api.<子域>.ghe.com` |
| Proxy（推理、模型目录、身份核对） | `api.githubcopilot.com`、`api.github.com` | `copilot-api.<子域>.ghe.com`、`api.<子域>.ghe.com` |

- **默认**：模板新建 NAT Gateway，AKS 子网经固定公网 IP 出站（输出 `NAT_EGRESS_IP`），空闲超时 15 分钟。GitHub 企业启用了 IP 允许列表时，把这个 IP 加进去。
- **必须经客户防火墙出站**（中心辐射网络、强制隧道）：`GHCP_AKS_OUTBOUND_TYPE=userDefinedRouting`，防火墙按上表放行，并把防火墙的 TCP 空闲超时设为不小于 15 分钟。
- **必须经 HTTP 网关访问 GitHub API** 时设置 `GHCP_GITHUB_API_BASE_URL`（Proxy 与 SSO 用同一个值）。
- 部署过程本身还需要：运维机访问 Azure 管理面和 AKS API Server；`az acr import` 由 Azure 从 Docker Hub 拉取镜像，集群不需要访问 Docker Hub。

## 5. 管理端访问

| 操作 | 内网模式下的做法 |
| --- | --- |
| 初始化 Console | 部署后立即用 `kubectl port-forward svc/ghcp-console 7004:7004` 在本机打开并创建管理员（初始化前第一个打开 Console 的人就能创建管理员，README 第 6 节） |
| 日常管理 Console | 管理员经 VPN / ExpressRoute 访问 `http://<Console ILB IP>:7004`，或登录 VNet 内的跳板机 / Azure Bastion 后访问。VPN 地址池等来源写进 `GHCP_INTERNAL_ALLOWED_CIDRS`；它会**取代**默认的 VNet 地址空间，所以跳板机所在子网也要一起写进去 |
| 配置 GitHub SAML | 企业 Owner 在 GitHub 上保存 SAML 设置前，GitHub 要求在**他自己的浏览器**里通过 “Test SAML configuration”：这台浏览器必须能打开 SSO 地址，所以 Owner 也要在 VPN 内或跳板机上操作 |
| EMU 用户在 GitHub 网页登录（例如首个企业管理员） | 同上，浏览器会被重定向到 SSO 登录页 |
| 没有 VPN / 跳板机时 | Console 日常管理用 `kubectl port-forward svc/ghcp-console 7004:7004`。配置 SAML 的 Owner 在本机 hosts 中把 SSO 地址里的主机名指向 `127.0.0.1`，并执行 `kubectl port-forward svc/ghcp-sso 7001:7001`，即可在自己的浏览器里完成 “Test SAML configuration”。GitHub 会把浏览器跳转到 SAML 设置中的地址，所以这种做法要求 SSO 地址使用主机名（第 6 节）。只需要 AKS API Server 访问权限和集群 RBAC，不需要 VPN 或跳板机 |
| kubectl / 运维 | 公网 API Server 加授权 IP，或私有集群 + VNet 内的运维机；经 Global Secure Access、企业代理或 VPN 时，API Server 看到的来源是代理出口，授权 IP 要按实际来源填写 |

GitHub 服务端从不主动连接 SSO：SAML 全部经浏览器中转，SCIM 是 SSO 出站调用 GitHub API（public-access-design.md 第 2.1 节）。所以 SSO 只需要被 Login Pod 和管理员的浏览器访问到，内网完全可以工作。

## 6. SSO 地址要在配置 SAML 之前定好

`SSO_PUBLIC_BASE_URL` 是身份提供方身份的一部分：GitHub SAML 设置中的 Sign on URL（`<地址>/sso`）和 Issuer（`<地址>/metadata`）都来自它（public-access-design.md 第 8 节）。

- **默认值**：内网模式下是 `http://<SSO ILB IP>:7001`。
- **建议**：用一个稳定的内网 DNS 名代替 IP，例如 `http://sso.ghcp.<客户内网域名>:7001`，用 `GHCP_SSO_PUBLIC_BASE_URL` 设置。这个名字必须同时能被两边解析：
  - **Login Pod**：VNet 链接的 Azure 私有 DNS 区域（只能从已链接的 VNet 经 Azure DNS `168.63.129.16` 解析）。VNet 使用自定义 DNS 服务器时，这些服务器要持有这条记录，或把对应域名转发到 `168.63.129.16`，否则 Login Pod 解析不到；
  - **管理员浏览器**：公司 DNS 中的记录，或条件转发到 Azure。转发到私有 DNS 区域需要在 VNet 中部署 Azure DNS Private Resolver（入站终结点）或一台 DNS 转发器；没有 VPN 的管理员用本机 hosts（第 5 节）。
  这样以后换 IP、迁移集群、加 TLS 时，只要改 DNS 记录，不用改 GitHub 设置。
- **为什么改起来代价大**：地址一变，就要在 GitHub 企业的 SAML 设置中同步修改 Sign on URL 和 Issuer。在 GHE.com 的 EMU 企业上实测，这两个字段在 SAML 启用时不能直接编辑，必须**先关闭 SAML 再重新配置**（github.com 的 EMU 企业预计相同，未实测）；关闭 SAML 会停用企业的全部用户并收回 Copilot 席位，被收回的席位要到账单周期结束后才能重新分配。所以内网还是公网、SSO 用什么名字，要在第一次配置 SAML 之前确定。
- 以后如果要把 SSO 改为经公网访问（`publicAccess.sso`），地址同样会变成公网主机名，适用上面同样的代价。

## 7. 内网链路是明文 HTTP

内网模式下，下列链路都是 HTTP：

| 链路 | 内容 |
| --- | --- |
| LiteLLM → Proxy（:3000） | Proxy API key、调用方身份、提示词与模型输出 |
| 管理员浏览器 → Console（:7004） | 管理员登录凭据、会话 |
| 管理员浏览器 / Login → SSO（:7001） | 池用户与管理员的 SSO 登录表单（密码） |

模板依靠以下措施控制风险：内部负载均衡只放行指定来源网段；启用网络策略引擎时 NetworkPolicy 只放行指定的 namespace / Pod；Pod 之间、私有终结点都在 VNet 内；跨网络的那一段由 VPN / 专线自身加密（IPsec 或运营商专线）。到 GitHub / Copilot 的出站都是 HTTPS，MySQL 强制 TLS。

如果客户的安全规范要求 VNet 内也必须是 TLS，模板目前没有现成方案，需要额外工作（都未在 Azure 部署中验证）：

- 在集群内装一个只有内部负载均衡的 Ingress 控制器，用通用部署包中的 `components/ingress-console`、`components/ingress-sso` 为 Console 和 SSO 加 TLS（SSO 地址随之变为 `https://`，按第 6 节在配置 SAML 前定好）；Proxy 同样需要一个 TLS 入口，并且 LiteLLM 要信任对应的 CA。
- **不要**用 App Gateway 的私网前端承载 Proxy 的长请求：App GW 私网前端的 TCP 空闲超时固定 5 分钟、不可配置（public-access-design.md 第 7 节）。

## 8. 超时与长连接

推理请求最长 600 秒（`POOL_INFERENCE_TIMEOUT_SECONDS`），非流式请求在完成前连接上没有任何数据，所以链路上每一段的空闲超时都要覆盖它：

| 环节 | 要求 |
| --- | --- |
| Proxy 内部负载均衡 | 模板已设置 15 分钟（`azure-load-balancer-tcp-idle-timeout: "15"`；Azure 默认 4 分钟并发送 RST） |
| LiteLLM 自己的内部负载均衡（如果客户端经它访问 LiteLLM） | 由 LiteLLM 的部署管理，需要加同样的注解 |
| VPN 网关、防火墙、NAT 设备（跨网络时） | 不小于 15 分钟 |
| NAT Gateway（出站） | 模板默认 15 分钟 |
| LiteLLM | GHCP 模型的 `timeout` 不小于 610 秒，`max_retries: 0`；注意全局 `request_timeout` 较小时，模型级 `timeout` 要显式写上 |
| 调用 LiteLLM 的客户端 | 不小于 610 秒 |

## 9. 内网与公网怎么选

| | 内网（本文） | 公网（`publicAccess.proxy`） |
| --- | --- | --- |
| 适用 | LiteLLM 与本部署同集群、同 VNet / 对等 VNet，或能建 VPN / 专线 | LiteLLM 在其他网络且无法建立私网互联 |
| 暴露面 | 无入站公网入口 | App GW 公网 IP（WAF、来源白名单、推理路径白名单） |
| 额外组件与费用 | 无（跨网络时有 VPN / 专线费用） | App GW WAF_v2 固定小时费 + 容量单位 |
| TLS | 内网 HTTP（第 7 节） | App GW 终止 TLS，需要证书；客户没有证书时用私有 CA，LiteLLM 要信任它并配置 hosts |
| 身份风险 | 持有 API key 且在允许网段内的一方可以冒用身份 | 同左，范围是白名单内的公网来源（public-access-design.md 第 4.3 节） |
| 建设方 | 跨网络时需要客户网络团队 | 模板自带 |

**从公网模式切换到内网**（例如后来建好了 VPN）：

1. 打通私网互联，确认 LiteLLM 侧能路由到 ILB 子网。
2. `azd env set GHCP_PROXY_ILB true`、`GHCP_PROXY_ILB_ALLOWED_CIDRS=<LiteLLM 来源网段>`，`azd hooks run postprovision`，记下 Proxy ILB IP。**先开 ILB 再关公网**：关闭 `publicAccess.proxy` 时，postprovision 会删除 Proxy 内部负载均衡，除非 `GHCP_PROXY_ILB=true`。
3. LiteLLM 侧：把 `GHCP_POOL_API_BASES` 改为同时包含新旧两个地址（逗号分隔），逐个把模型的 `api_base` 改为 `http://<ILB IP>:3000` 并验证；全部切换后删掉旧地址、hostAliases 和私有 CA 配置。
4. 从 `GHCP_PUBLIC_ACCESS` 中关闭 `proxy`，`azd provision`。所有端点（`sso`、`console`、`litellm`、`proxy`）都关闭后，增量部署不会删除已有的 App GW、公网 IP 和 WAF 策略，需要手工删除（README 第 7 节）。
5. SSO 如果一直是内网地址，不受影响，不需要改 GitHub SAML。

## 10. 部署前要向客户确认

[部署前信息收集清单](../../docs/multi-enterprise-azure-predeploy-checklist.md)中与内网相关的项目：

- 0.3 LiteLLM 部署在哪里；跨网络时，互联方式（VPN / ExpressRoute / Private Link）、建设负责人和时间。
- 第 2 节：VNet 与子网网段（不能与本地网络、对等网络、对端云的网段重叠）、Pod / Service 网段、出站方式与防火墙放行、DNS、管理员访问方式（`GHCP_INTERNAL_ALLOWED_CIDRS`）、API Server 访问方式。
- 第 3 节：LiteLLM 的来源网段（`GHCP_PROXY_ILB_ALLOWED_CIDRS`）和负责人。
- 第 5 节：SSO 的最终地址（本文第 6 节），以及企业 Owner 配置 SAML 时从哪里访问 SSO。
- 安全规范是否要求 VNet 内也使用 TLS（第 7 节）。

## 11. 验证情况

| 场景 | 状态 |
| --- | --- |
| 纯内网部署端到端（测试订阅，2026-11-02，r4）：SSO / Console 内部负载均衡、开户、推理 | 已验证（11/11 项通过；GitHub / Copilot 为集群内 mock，推理在集群内直连 Proxy，没有经过任何内部负载均衡） |
| Proxy 内部负载均衡及其 NetworkPolicy、15 分钟空闲超时 | 部分验证：作为 App GW 后端实测过（15 分钟空闲超时经 App GW 测得）；关闭 `proxy` 后的删除行为已在 Azure 实测；`GHCP_PROXY_ILB=true` 时的保留只有渲染测试与代码核对 |
| LiteLLM 经 Proxy 内部负载均衡、HTTP 访问 | **未在 Azure 上验证**（渲染测试覆盖；Proxy 内部负载均衡只作为 App GW 后端实测过） |
| 同集群 LiteLLM（ClusterIP + NetworkPolicy） | 渲染与模板检查通过；复用 AKS 的整套流程未在 Azure 上执行 |
| 跨网络 VPN / ExpressRoute / Private Link Service | **未验证**（模板外） |
| 私有集群、复用 VNet / AKS | **未验证**（README 第 12 节） |
| VNet 内 TLS（第 7 节的 Ingress 方案） | **未验证** |
