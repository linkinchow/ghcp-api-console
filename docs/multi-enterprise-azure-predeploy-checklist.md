# GHCP 多企业版 Azure 部署：部署前信息收集清单

用途：在部署多企业版之前向客户收集信息、确认前提。部署用的是 [`deploy/azure/`](../deploy/azure/README.md)（azd + Bicep）。这份清单可以直接发给客户：客户填写最后一列，我方据此设置 azd 环境变量（“参数”列）。

- 每一项的详细说明见“参数”列指向的章节：“部署指南”指 [Azure 部署 README](../deploy/azure/README.md)，“新部署指南”指 [多企业版新部署指南](multi-enterprise-new-deployment-guide.md)。
- 标 **（定后不能改）** 的项目只能在首次部署时设定：系统开始使用后（已经开出账号或建了 SSO 用户）再修改，服务会拒绝启动；网段类的项目则要删掉重建集群。部署前务必确认准确。
- 清单中不要写入机密的值（token、PAT、密码、私钥）。机密在部署时由客户直接写入 Key Vault（部署指南第 5.2 节）。

“必填”列的含义：

| 标记 | 含义 |
| --- | --- |
| **必填** | 没有默认值，必须提供，否则无法部署 |
| **必须确认** | 不一定要填值，但必须得到客户的明确答复（例如“没有 Azure Policy 限制”），否则部署可能中途失败或上线后出问题 |
| **条件必填** | 只在括号里的情况下必填，其他情况不用填 |
| **可选** | 不填就用后面写的默认值 |

## 0. 先定三件事

这三项决定整体架构，其余项目都依赖它们，第一次沟通就要问清楚。三项都是**必须确认**。

| # | 问题 | 选项与影响 | 客户填写 |
| --- | --- | --- | --- |
| 0.1 | **要接入几个 GitHub 企业？每个企业在 github.com 还是 GHE.com（数据驻留）？** | 一套部署可以管理多个企业，**github.com 和 GHE.com 的企业可以混用**，每个企业单独配置（第 5 节每个企业填一份）。第一个企业是 `default`，用 azd 环境变量配置（`GHCP_GITHUB_HOSTING` 等）；其余企业写在 registry 中，部署后也可以随时添加（部署指南第 8.6 节）。每个企业的托管方式和 slug 有数据后都不能改 | |
| 0.2 | **每个企业是否专门用于账号池？** | EMU 企业只能配置一个身份提供方，账号池的 SSO 就是该企业的身份提供方。某个企业已经接入 Entra ID、Okta 等时，要为账号池另开一个 EMU 企业 | |
| 0.3 | **LiteLLM 部署在哪里？** | 决定 Proxy 的暴露方式（第 3 节）：同一个 AKS → 只在集群内；同一 VNet 或对等 VNet → 内部负载均衡；其他位置（经公网）→ App Gateway 公网入口加来源白名单（不推荐，第 4 节） | |

## 1. Azure 订阅与治理

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| 订阅 ID、租户 ID | **必填** | 部署目标 | `AZURE_SUBSCRIPTION_ID`（必须显式设置） | |
| 地域 | **必填** | 所选 VM 规格、MySQL SKU、ZRS 磁盘、可用区在该地域都要可用 | `AZURE_LOCATION`；部署指南第 2 节 | |
| 资源组 | 可选：默认由模板新建 `rg-<环境名>` | 可以指定名字。客户先建好资源组时，模板直接使用它，但必须在同一地域，模板会改写它的标签。模板是订阅级部署，即使用已有资源组，部署人也需要订阅级的部署权限 | `GHCP_NAME_OVERRIDES` 的 `resourceGroup` | |
| AKS 节点资源组 | 不用填，**必须确认** | AKS 自动创建 `MC_<资源组>_<AKS 名>`，放节点、磁盘、负载均衡。客户的命名策略、Azure Policy、成本自动化（例如定时停机、磁盘降级）要把它和上面的资源组一起考虑：自动化要排除这两个资源组，否则数据盘会被降级后无法挂载 | 部署指南第 12 节 | |
| 部署人权限 | **必须确认** | 订阅 Owner，或 Contributor + User Access Administrator（模板会创建角色分配）。复用其他资源组的 VNet 或 AKS 时，还需要那些资源组的权限 | 部署指南第 2 节 | |
| 资源提供程序 | **必须确认** | 首次使用的订阅要注册 ContainerService、DBforMySQL、ContainerRegistry、KeyVault、Network 等 | 部署指南第 2 节 | |
| 配额 | **必须确认** | AKS 节点所选 VM 系列的 vCPU 配额（默认 system 2 × `Standard_D2s_v5`，user 2–5 × `Standard_D4s_v5`）；MySQL SKU | 部署指南第 3.3、3.4 节 | |
| **Azure Policy 限制** | **必须确认**（没有就答“无”） | 例如禁止公网 IP、强制私有终结点、限定地域或 SKU、必填标签、禁止本地账户等。这些限制容易让部署中途失败，请提前列出 | — | |
| 资源命名与标签 | 可选：默认名由环境名生成（`aks-<环境名>`、`mysql-<环境名>-<随机后缀>` 等），只带 `azd-env-name` 标签 | 客户有命名规范或必填标签时提供 | `GHCP_NAME_OVERRIDES`、`GHCP_RESOURCE_SUFFIX`、`GHCP_TAGS` | |
| 日志与监控 | 可选：默认新建 Log Analytics，保留 30 天，开启 Container Insights | 有已有工作区或保留要求时提供 | `GHCP_LOG_RETENTION_DAYS` 等，部署指南第 3.4 节 | |

## 2. 网络

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| 新建 VNet，还是复用已有的 VNet 或 AKS | 可选：默认新建 VNet 和 AKS | 和 LiteLLM 共用时可以复用 | 部署指南第 9 节 | |
| VNet 地址空间与四个子网（AKS、私有终结点、内部负载均衡、App Gateway） | 可选，但**必须确认不重叠**：默认 VNet `10.40.0.0/16`，子网 `10.40.0.0/22`、`10.40.4.0/26`、`10.40.4.64/27`、`10.40.5.0/24` | 不能和本地网络、对等 VNet 重叠；默认值很可能和客户已有网段冲突，一般要客户分配。也可以压缩到一个 /24（测试环境这样部署过） | `GHCP_VNET_ADDRESS_PREFIXES`、`GHCP_*_SUBNET_PREFIX`；第 3.2 节 | |
| Pod 网段、Service 网段（定后不能改） | 可选，但**必须确认不重叠**：默认 `10.244.0.0/16`、`10.41.0.0/16` | 集群内部网段，不能和任何可达网络重叠（包括同一 VNet 中其他集群的 Service 网段） | `GHCP_POD_CIDR`、`GHCP_SERVICE_CIDR` | |
| **出站方式** | 可选：默认新建 NAT Gateway（固定公网出口 IP） | 流量必须经客户的防火墙（中心辐射网络、强制隧道）时，用 `userDefinedRouting`，并在防火墙放行新部署指南第 2.2 节列出的 GitHub / Copilot 主机（HTTPS 443） | `GHCP_AKS_OUTBOUND_TYPE`、`GHCP_EXISTING_NAT_GATEWAY_ID` | |
| 经代理或网关访问 GitHub API | 条件必填（必须经网关访问时）；默认直连 GitHub API | 填写网关地址 | `GHCP_GITHUB_API_BASE_URL` | |
| DNS | 可选：默认新建 ACR、Key Vault、MySQL 的私有 DNS 区域并链接本 VNet；使用 Azure 默认 DNS | 有自定义 DNS 服务器，或 hub 中已有集中管理的 privatelink 私有 DNS 区域时提供。已有区域就要复用：同一区域对同一 VNet 只能链接一次 | `GHCP_EXISTING_PRIVATE_DNS_ZONE_IDS` | |
| 管理员从哪里访问 Console 与 SSO | **必须确认**；来源网段可选，默认只放行本 VNet | 默认 Console 和 SSO 只有内网地址，并且只放行允许列表中的来源。请说明管理员的访问方式：公司网络经 VPN 或 ExpressRoute 直连（提供 VPN 地址池等来源网段），或者经跳板机、Bastion 登录 VNet 内的机器后访问（跳板机在本 VNet 内时不需要额外放行）。配置 GitHub SAML 的企业 Owner 也要用这种方式访问 SSO，完成 “Test SAML configuration” | `GHCP_INTERNAL_ALLOWED_CIDRS` | |
| AKS API Server 的访问方式 | 可选：默认公网 API Server、不限制来源（**建议**至少填运维出口 IP） | 私有集群（部署命令要在 VNet 内执行：跳板机、自托管流水线或 VPN），或者公网 API Server 加授权 IP（运维的实际出口 IP） | `GHCP_PRIVATE_CLUSTER`、`GHCP_API_SERVER_AUTHORIZED_IP_RANGES` | |
| 可用区 | 可选：默认 3 个可用区，磁盘用 ZRS | 地域不支持时改为不使用可用区 | `GHCP_AVAILABILITY_ZONES`；第 10 节 | |

## 3. LiteLLM 接入

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| LiteLLM 位置（见 0.3） | **必须确认** | 同一 AKS：要设置 LiteLLM 所在命名空间（**条件必填**）和 Pod 标签（可选，默认 `app=litellm`），NetworkPolicy 只放行它。同一或对等 VNet 的另一个集群：Proxy 用内部负载均衡，要提供 LiteLLM 节点子网（**条件必填**） | `GHCP_LITELLM_NAMESPACE`、`GHCP_LITELLM_POD_LABEL`；`GHCP_PROXY_ILB`、`GHCP_PROXY_ILB_ALLOWED_CIDRS` | |
| LiteLLM 的出口 IP | 条件必填（LiteLLM 经公网访问 Proxy 时） | 第 4 节的白名单。出口有多个 IP 时全部列出 | `proxyAllowedSourceCidrs` | |
| LiteLLM 版本、配置的负责人 | **必须确认** | 需要安装身份 Hook，配置 `GHCP_POOL_API_BASES`、`GHCP_PROXY_API_KEY` 和模型的 `api_base`（只写协议加主机，不带 `/v1`） | 新部署指南第 8 节 | |
| 推理请求的时限 | 可选：默认 120 秒（`POOL_REQUEST_TIMEOUT_SECONDS`） | 有超过 2 分钟的请求（例如长时间的非流式请求）时，设置 `POOL_INFERENCE_TIMEOUT_SECONDS`（最多 600 秒），LiteLLM 和客户端的超时也要相应放宽 | `GHCP_PROXY_CONFIG_OVERRIDES` | |

## 4. 对外暴露（可选）

默认全部只在内网。需要公网访问时，App Gateway WAF_v2 提供入口，后端服务始终没有公网地址（部署指南第 7 节）。

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| 哪些入口要对外 | **必须确认**；默认全部不对外 | 常见的只有两种：**Console**（管理员不经 VPN 或跳板机、直接从公网管理时）；**Proxy**（LiteLLM 不在同一 VNet、只能经公网调用时；不推荐，持有 `API_KEY` 的人可以冒用任意调用方身份，必须加白名单）。另外两个很少需要：**LiteLLM**（客户自己的 LiteLLM 和 GHCP 部署在一起、用户从公网访问时）；**SSO**（只有在有人必须从公网、不经 VPN 用这个 SSO 登录 GitHub 企业时，例如没有 VPN 的外部管理员）。**Login 永远不需要对外** | `GHCP_PUBLIC_ACCESS` | |
| 每个入口的域名 | 条件必填（对外的每个入口） | 例如 `console.<客户域名>`。公网 DNS 记录由客户创建，指向部署输出的 `APPGW_PUBLIC_IP` | `hostNames` | |
| TLS 证书 | 条件必填（有入口对外时）；Key Vault 中的证书名默认 `ghcp-public-tls` | 不带密码的 PFX，或者已经在 Key Vault 中的证书；可以是通配符证书。部署时写入 Key Vault | `certificateNames`；第 5.2 节 | |
| 来源白名单 | 条件必填（Console、Proxy 对外时）；SSO、LiteLLM 可以显式同意对任意来源开放 | 管理员出口、LiteLLM 出口等。Console 只能用白名单 | `allowedSourceCidrs`、`litellmAllowedSourceCidrs`、`proxyAllowedSourceCidrs` | |
| Proxy 对外时的客户端证书（mTLS） | 可选（Proxy 对外时**建议**）：默认不要求客户端证书 | 签发 LiteLLM 客户端证书的 CA（公开证书）。仓库只验证了证书格式，没有用真实客户端做端到端验证 | `proxyClientCaCertificate` | |
| LiteLLM 对外 | 条件必填（LiteLLM 对外时提供地址）；端口默认 4000，健康检查路径默认 `/health/liveliness` | LiteLLM 的内部负载均衡地址；该 Service 要设置 15 分钟空闲超时注解 | `litellmBackend` | |

## 5. GitHub 企业（每个企业填一份）

GitHub 侧的操作步骤（含截图）见 [配置手册](../guidance/guidance.md)。“参数”列中，`GHCP_*` 是第一个企业（`default`）的 azd 环境变量；其他企业对应 registry 中的同名字段和 Key Vault 机密 `ghcp-ent-<企业 ID>-*`（[registry 配置参考](multi-enterprise-registry.md)，部署指南第 8.6 节）。

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| 企业 ID（定后不能改） | 条件必填（`default` 之外的企业）；第一个企业固定为 `default` | 部署内部用的标识：以小写字母开头，由小写字母、数字和连字符组成，2–32 个字符，例如 `contoso` | registry `id` | |
| 托管方式（定后不能改） | **必填**（`default` 不填时为 github.com） | github.com 或 GHE.com | `GHCP_GITHUB_HOSTING`；registry `github.baseUrl` | |
| 企业 slug（定后不能改） | **必填** | `https://github.com/enterprises/<slug>` 中的 slug | `GHCP_ENTERPRISE_SLUG`；registry `github.slug` | |
| 企业 shortcode（定后不能改） | 条件必填（github.com 企业） | EMU 用户名的后缀（`<handle>_<shortcode>`）。github.com 企业漏填时，代码会用内置值 `octo` 且不报错，开出的账号名都会错 | `GHCP_ENTERPRISE_SHORTCODE`；registry `github.shortcode` | |
| 子域（定后不能改） | 条件必填（GHE.com 企业） | `<子域>.ghe.com` | `GHCP_GHE_SUBDOMAIN`；registry `github.baseUrl` | |
| 池账号邮箱域名（定后不能改） | **必填** | 池账号的 SCIM 邮箱域名，例如 `pool.<客户域名>`。各企业之间不能重复 | `GHCP_POOL_ACCOUNT_EMAIL_DOMAIN`；registry `pool.accountDomain` | |
| 预热模型 | **必填**（整个部署一个值，可以是按顺序尝试的逗号分隔列表） | 开户时验证凭据用的模型，必须在每个企业的模型策略允许范围内。不进入配置指纹，部署后可以随滚动更新更换（例如模型下线前）；从旧镜像升级并同时换模型时，把旧值写进 `GHCP_PROXY_CONFIG_OVERRIDES` 的 `POOL_WARMUP_MODEL_PREVIOUS`（[配置参考第 2.3 节](user-pool-configuration-reference.md)） | `GHCP_POOL_WARMUP_MODEL` | |
| SCIM token | **必填** | setup user 的 PAT（`scim:enterprise`）。部署时由客户写入 Key Vault | 新部署指南第 2.3 节 | |
| Copilot 席位 PAT | **必填** | 能管理企业 Copilot 席位、读取 billing usage（例如 `manage_billing:copilot`）。部署时写入 Key Vault | 同上 | |
| SAML 签名证书与私钥 | **必填**（客户提供，或由我方生成后交给客户） | **每个企业要用各自独立的证书** | 同上；部署指南第 8.6 节 | |
| 企业 Owner 配合 | **必须确认**（配合时间） | 服务部署后，由企业 Owner 在 GitHub 上填写 SAML 设置（Sign on URL、Issuer、证书）。**保存前 GitHub 要求在配置人自己的浏览器里通过 “Test SAML configuration”**，所以这台浏览器必须能访问 SSO 地址（内网 SSO 时，要在 VPN 或跳板机上操作） | 新部署指南第 6 节 | |
| Copilot 开通与席位预算 | **必须确认**；cap 不填时：`default` 为 100，其他企业为 10 | 账号池中每个账号（包括空闲的）都占一个席位。请给出这个企业可用的席位上限，即该企业的 cap。部署后在 Console 可以修改 | `GHCP_PROXY_CONFIG_OVERRIDES` 的 `POOL_MAX_ACCOUNTS`；registry `pool.initialMaxAccounts`；管理员手册任务 5 | |
| **模型策略** | **必须确认** | 企业 Copilot 策略中要启用调用方使用的模型（例如 Claude 系列），也包括上面的预热模型 | — | |
| **企业 IP 白名单** | 条件必填（企业启用了 IP allow list 时） | 要把部署的出口 IP（NAT 或防火墙的出口）加进去 | — | |
| GHE.com 的 OAuth client | 可选：默认使用内置的 client ID | 内置 client ID 能否用于 `*.ghe.com` 还没有在真实环境中确认，GHE.com 客户请先在预发布环境验证 | 新部署指南第 2.3 节 | |
| Models 页管理员 | 可选：默认不配置（Console Models 页不可用） | Console Models 页使用的企业管理员账号 | [Models 使用指南](models-admin-guide.md) | |

## 6. 规模与运营

| 项目 | 必填 | 说明 | 参数 / 文档 | 客户填写 |
| --- | --- | --- | --- | --- |
| 预计调用方数量（LiteLLM 的 virtual key 数） | **必须确认** | 每个调用方独占一个账号，决定 cap（第 5 节）和空闲目标。空闲目标默认 0，部署后不会自动开户，确认无误后在 Console 调高；租约默认 48 小时 | [管理员手册](admin-manual/README.md)任务 4、5 | |
| Proxy 副本数 | 可选：默认 2（2–20） | MySQL 连接数约为（副本数 + 1）× 10 | `GHCP_PROXY_REPLICAS` | |
| MySQL 规格与高可用 | 可选：默认 GeneralPurpose `Standard_D2ads_v5`、MySQL 8.4、跨区高可用、存储 64 GB、备份保留 14 天 | 有规格、高可用或备份要求时提供 | 部署指南第 3.4 节 | |
| Console 管理员 | **必须确认**（谁来担任） | 首个管理员在部署后初始化 | 新部署指南第 7.2 节 | |
| 维护窗口与变更流程 | **必须确认** | 首次部署、以后升级时的停机窗口。AKS 自动升级默认关闭 | 部署指南第 3.3 节 | |
| 合规要求 | 可选：默认日志保留 30 天、MySQL 备份保留 14 天、Key Vault 清除保护开启（开启后不能关闭） | 有更严格的保留或数据驻留要求时提供 | 部署指南第 3.4 节 | |

## 7. 我方执行部署所需

| 项目 | 说明 |
| --- | --- |
| 运维机器 | Azure CLI、Bicep、azd、PowerShell 7、kubectl / kubelogin、Node.js 20+（部署指南第 2 节）。私有集群时，这台机器必须在 VNet 内 |
| 访问方式 | 部署人的 Azure 账号与权限（第 1 节）；需要访问 Key Vault 数据面时，提供运维出口 IP（`GHCP_KEY_VAULT_ALLOWED_IP_RANGES`），或者在 VNet 内操作 |
| 机密的写入 | SCIM token、席位 PAT、SAML 证书与私钥、TLS 证书：由客户在部署时用 `hooks/Set-GhcpSecret.ps1` 直接写入 Key Vault，不经过我方 |
| 镜像 | 部署时从 Docker Hub 按 digest 导入客户 ACR（`az acr import`），集群不需要访问 Docker Hub |

## 8. 部署前确认

- [ ] 第 0 节三件事已确定：企业数量与各自的托管方式、各企业是否专用、LiteLLM 位置。
- [ ] 所有标“必填”的项目都已提供，标“必须确认”的项目都已得到答复。
- [ ] 订阅、资源组、地域、权限、配额、Azure Policy、成本自动化的排除已确认（第 1 节）。
- [ ] 网段已分配且不重叠；出站方式已确定，防火墙已放行 GitHub / Copilot 主机（第 2 节）。
- [ ] LiteLLM 的接入方式和负责人已确定（第 3 节）。
- [ ] 需要对外时：域名、证书、白名单、DNS 负责人已确定（第 4 节）。
- [ ] 每个 GitHub 企业：托管方式、slug、shortcode 或子域、邮箱域名、SCIM token、席位 PAT、SAML 证书、Owner 配合时间、席位预算、模型策略、IP 白名单已确认（第 5 节）。
- [ ] 调用方数量、cap、Proxy 副本数、MySQL 规格已确定（第 6 节）。
- [ ] 标“定后不能改”的值都已确认：每个企业的 ID、托管方式、slug、shortcode 或子域、池账号邮箱域名；Pod 与 Service 网段。预热模型部署后可以更换，但首次部署前也要确认它在模型策略允许范围内。
