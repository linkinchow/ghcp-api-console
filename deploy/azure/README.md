# Azure 部署（azd + Bicep）：GHCP Proxy 多企业版 multi-ea1a29e-amd64-r4

本目录把多企业版 `multi-ea1a29e-amd64-r4`（Proxy、SSO、Login、Console 四个服务）部署到 Azure：AKS + Azure Database for MySQL 灵活服务器 + ACR + Key Vault + Log Analytics，可选 Application Gateway WAF_v2 公网入口。应用清单复用 [`deploy/kubernetes/`](../kubernetes/README.md) 的 base 与 overlay，只在其上叠加 `components/azure-aks`，不复制、不修改 base。

- 新部署的业务配置（变量含义、GitHub 侧 SAML / SCIM / 席位、开池、LiteLLM 接入、验收清单）仍以 [多企业版新部署指南](../../docs/multi-enterprise-new-deployment-guide.md) 和 [Kubernetes README](../kubernetes/README.md) 为准，本文只写 Azure 相关部分。
- 部署前要向客户收集的信息（订阅与治理、网络、LiteLLM、对外暴露、GitHub 企业、规模）见 [部署前信息收集清单](../../docs/multi-enterprise-azure-predeploy-checklist.md)。
- 公网访问开关的设计与取舍见 [public-access-design.md](public-access-design.md)。
- 与旧的单企业版 Azure 部署（AKS + PostgreSQL + Redis）的区别：不再使用 PostgreSQL 和 Redis；Proxy 的共享存储是 MySQL；机密在 Key Vault；镜像按 digest 从 Docker Hub 复制，不在部署时构建。
- 文中所有名称、地址、主机名都是占位值或文档地址段。实际值只放在 azd 环境（`.azure/`，不入库）或客户的私有仓库中。

## 0. 目录

```text
deploy/azure/
├── azure.yaml                   azd 项目：只管理环境与基础设施，hook 部署应用
├── infra/
│   ├── main.bicep               订阅级入口：资源组及下面全部模块
│   ├── main.bicepparam          参数（全部来自 azd 环境变量，见第 3 节）
│   ├── types.bicep              公网开关等对象参数的类型
│   ├── bicepconfig.json         严格的 linter 规则
│   └── modules/                 network、subnet、private-dns-zone、private-endpoint、log-analytics、aks、aks-existing、
│                                managed-prometheus、workload-identity、user-assigned-identity、role-assignments、
│                                subnet-role-assignment、acr、key-vault、key-vault-secret、mysql、waf-policy、app-gateway、
│                                diagnostics-storage（可选：Proxy 错误诊断的共享 Azure Files NFS，第 10.1 节）
├── hooks/                       PowerShell 7：preprovision、postprovision、deploy-app、predown、Set-GhcpSecret、Restore-GhcpData、common
├── scripts/render-overlay.mjs   按 azd 环境生成本环境的私有 overlay（.generated/<环境>/，不入库）
├── scripts/enterprise-registry.mjs  多企业 registry 的 Key Vault / 挂载约定与校验（第 8.6 节）
├── enterprise-registry.azure.example.json  按本部署约定写的 registry 示例（两个新增企业）
├── k8s/mysql-bootstrap/         MySQL 账号初始化 Job（用 Proxy 镜像，无额外镜像）
├── images.json                  四个镜像的 Docker Hub digest（与 base 一致，测试校验）
├── public-access-design.md      公网访问开关的设计
└── azure.test.mjs               静态检查（第 12 节）

deploy/kubernetes/
├── components/azure-aks/        AKS 适配组件（ACR、Key Vault CSI、MySQL CA、StorageClass、内部负载均衡）
├── components/azure-proxy-ilb/  可选：Proxy 内部负载均衡（LiteLLM 在另一个集群时）
├── components/azure-shared-diagnostics/  可选：Proxy 错误诊断放到所有副本共享的 Azure Files NFS（第 10.1 节）
├── overlays/azure-aks/          github-com + azure-aks 的模板 overlay（不用 azd 时使用）
└── azure-aks.test.mjs           AKS overlay 的静态检查
```

## 1. 架构

```text
                    （可选）公网 ── App GW WAF_v2 公网前端 ─┐            管理员 / VPN ──┐
                                                         │                           │
VNet（新建或复用） ─────────────────────────────────────────┼───────────────────────────┼──────────────
  snet-ghcp-appgw   App GW（公网 + 私网前端 .10，WAF 策略/端点）──► 内部负载均衡 IP ◄────┘
  snet-ghcp-ilb     SSO :7001（.4）  Console :7004（.5）  [Proxy :3000（.6），可选]
  snet-ghcp-aks     AKS 节点（system 池：kube-system；user 池：四个服务）──NAT Gateway──► 固定公网出口 IP
                      ghcp namespace：Proxy ×N（MySQL）、SSO / Login / Console ×1（Azure Disk）
  snet-ghcp-pe      私有终结点：MySQL（mysqlServer）、Key Vault（vault）、ACR（registry）
  私有 DNS 区域      privatelink.mysql.database.azure.com、privatelink.vaultcore.azure.net、privatelink.azurecr.io
Log Analytics ◄── Container Insights、AKS / MySQL / App GW 诊断；（可选）Azure Monitor 工作区 + Grafana
```

| 资源 | 说明 |
| --- | --- |
| VNet、子网、NSG | 四个子网（第 3.2 节网段）；NSG 只为占住绑定（企业治理策略会给无 NSG 子网绑定空 NSG）；App GW 子网有 v2 必需的 GatewayManager 规则，并委派给 `Microsoft.Network/applicationGateways`（第 9 节） |
| NAT Gateway | AKS 子网的固定出口 IP（输出 `NAT_EGRESS_IP`），供 GitHub / GHE.com 的 IP 允许列表；空闲超时 15 分钟（覆盖 600 秒推理） |
| AKS | Azure CNI Overlay（Pod 不占 VNet 地址）、Cilium 数据面与网络策略、OIDC + Workload Identity、Key Vault CSI 插件（轮换开启）、Entra ID + Azure RBAC、system / user 节点池跨可用区、可选私有集群 |
| MySQL 灵活服务器 | 8.0（可选 8.4）、私有终结点、禁用公网、`require_secure_transport=ON`、utf8mb4、`log_bin_trust_function_creators=ON`、自动扩容存储、备份保留 14 天、默认区域冗余高可用 |
| ACR Premium | 只存四个发布镜像（按 digest 复制）；禁用公网；kubelet 标识 AcrPull |
| Key Vault | RBAC 授权、禁用公网（可选运维 IP）、清除保护；全部应用机密 |
| 身份 | `id-<环境>-ghcp-workload`（联合凭据 → ServiceAccount `ghcp-workload`，Key Vault Secrets User）；公网模式另有 `id-<环境>-appgw`（读取证书）；部署人员获得新建集群的 AKS RBAC Cluster Admin |
| App GW WAF_v2 | 只在公网开关打开时部署（第 7 节） |

**机密流**：Key Vault →（CSI 驱动以 ServiceAccount `ghcp-workload` 的联合身份换取 Entra token）→ 每个 Pod 只挂载自己的 SecretProviderClass → 同步出 base 按名称引用的 Secret（`ghcp-internal`、`ghcp-proxy`、`ghcp-sso`、`ghcp-sso-saml`）→ 环境变量 / `/certs`。应用进程本身不持有任何 Azure 凭据（Pod 不带 `azure.workload.identity/use` 标签，`automountServiceAccountToken` 仍为 `false`）。

**身份流**：kubelet 托管标识 → ACR（AcrPull）；AKS 控制面标识 → AKS 子网、内部负载均衡子网（Network Contributor）；工作负载标识 → Key Vault（Secrets User）；App GW 标识 → Key Vault（Secrets User，证书）。

**出口流**：四个服务到 GitHub / GHE.com / Copilot 的 HTTPS 都经 NAT Gateway 的固定公网 IP；到 MySQL、Key Vault、ACR 走私有终结点，不出 VNet。需要按域名限制出口时，在 NAT 之前加 Azure Firewall（`GHCP_AKS_OUTBOUND_TYPE=userDefinedRouting`），放行的主机见新部署指南第 2.2 节。

## 2. 前提

工具（只在运维机器上，部署本身不在本机构建任何东西）：

| 工具 | 用途 |
| --- | --- |
| Azure CLI 2.6x 或更新，`az login` | 部署、镜像复制、机密写入 |
| Bicep CLI | `az bicep install`（下载到 `~/.azure/bin`）或独立安装的 `bicep`；azd 也会自动使用 |
| Azure Developer CLI（azd）1.x | 环境与参数管理、`azd provision` |
| PowerShell 7（`pwsh`） | hooks |
| kubectl（含内置 kustomize v5）、kubelogin | 部署应用；`az aks install-cli --subscription <订阅>` 可安装两者 |
| Node.js 20+ | 渲染脚本（不需要 `npm install`） |

权限：目标订阅上的 Owner，或 Contributor + User Access Administrator（模板会创建角色分配）。复用别的资源组中的 VNet / AKS 时，还需要那些资源组上的相应权限。

资源提供程序（首次使用的订阅，逐个注册）：

```bash
SUB=<订阅 ID>
for ns in Microsoft.ContainerService Microsoft.DBforMySQL Microsoft.ContainerRegistry Microsoft.KeyVault \
          Microsoft.Network Microsoft.ManagedIdentity Microsoft.OperationalInsights Microsoft.Insights \
          Microsoft.Monitor Microsoft.Dashboard; do
  az provider register --namespace "$ns" --subscription "$SUB"
done
```

确认地域支持：所选 VM 尺寸和配额、MySQL SKU（`az mysql flexible-server list-skus --location <地域> --subscription "$SUB"`）、ZRS 磁盘、可用区数量。

## 3. 参数

全部参数在 [`infra/main.bicepparam`](infra/main.bicepparam) 中读取 azd 环境变量（`azd env set <名称> <值>`），未设置时用默认值。常用项：

### 3.1 必填 / 部署前决定

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `AZURE_SUBSCRIPTION_ID` | — | **必须显式设置**；hook 从不借用 az CLI 的默认订阅，每条 az 命令都带 `--subscription` |
| `AZURE_LOCATION` | — | 部署地域 |
| `GHCP_GITHUB_HOSTING` | `github.com` | `github.com`（EMU）或 `ghe.com`（数据驻留）。首次启动后不能更改 |
| `GHCP_ENTERPRISE_SLUG` | — | 企业 slug |
| `GHCP_ENTERPRISE_SHORTCODE` | — | github.com 必填（留空时代码会用内置值 `octo` 且不报错） |
| `GHCP_GHE_SUBDOMAIN` | — | GHE.com 必填：`<子域>.ghe.com` 中的子域 |
| `GHCP_POOL_ACCOUNT_EMAIL_DOMAIN` | — | 池账号邮箱域名，有池成员后不能改 |
| `GHCP_POOL_WARMUP_MODEL` | — | 新账号凭据验证使用的模型（写入 `POOL_WARMUP_MODEL`；可以是按顺序尝试的逗号分隔列表）。不进入配置指纹，部署后可以更换：改值后 `azd provision` 或 `azd hooks run postprovision`，Proxy 滚动更新。从旧镜像升级并同时换模型时，在 `GHCP_PROXY_CONFIG_OVERRIDES` 中加入 `"POOL_WARMUP_MODEL_PREVIOUS":"<旧模型>"`；回滚旧镜像前要恢复发布前记录的指纹（[配置参考第 2.3 节](../../docs/user-pool-configuration-reference.md)） |
| `GHCP_CONFIG_APPROVED` | 未设置 | 核对第 4 步打印的摘要后设为 `true`，才会部署应用（对应 base 的 `GHCP_CONFIG_APPROVED` 门禁） |
| `GHCP_PROXY_REPLICAS` | `2` | Proxy 副本数（2–20）。连接数约 `(副本数 + 1) × 10`，须小于 MySQL `max_connections` |
| `GHCP_NAMESPACE` | `ghcp` | 应用的 namespace，绑定在 Workload Identity 的联合凭据上，部署后不要更改 |
| `GHCP_RESOURCE_SUFFIX` / `GHCP_NAME_OVERRIDES` / `GHCP_TAGS` | 空 / `{}` / `{}` | 资源名后缀（例如地域代码）；直接指定资源名（`resourceGroup`、`vnet`、`aks`、`acr`、`keyVault`、`mysql`、`diagnosticsStorage`）；按客户规范的标签 |

### 3.2 网络

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `GHCP_VNET_ADDRESS_PREFIXES` | `["10.40.0.0/16"]` | 新建 VNet 的地址空间。默认避开 LiteLLM AKS 模板的默认网段（VNet `10.30.0.0/16`、Service `10.31.0.0/16`、Pod `10.240.0.0/16`） |
| `GHCP_AKS_SUBNET_PREFIX` / `GHCP_PE_SUBNET_PREFIX` / `GHCP_ILB_SUBNET_PREFIX` / `GHCP_APPGW_SUBNET_PREFIX` | `10.40.0.0/22` / `10.40.4.0/26` / `10.40.4.64/27` / `10.40.5.0/24` | 四个子网 |
| `GHCP_POD_CIDR` / `GHCP_SERVICE_CIDR` | `10.244.0.0/16` / `10.41.0.0/16` | 集群内部网段，不得与任何可达网络重叠（包括共用 VNet 的其他集群的 Service CIDR）；创建后不能改 |
| `GHCP_INTERNAL_LB_IPS` | `{}` | 内部负载均衡固定 IP `{ "sso", "console", "proxy" }`；默认 ILB 子网的 `.4`、`.5`、`.6` |
| `GHCP_CREATE_NAT_GATEWAY` / `GHCP_EXISTING_NAT_GATEWAY_ID` / `GHCP_NAT_IDLE_TIMEOUT_MINUTES` | `true` / 空 / `15` | NAT Gateway |
| `GHCP_EXISTING_VNET_NAME` / `GHCP_EXISTING_VNET_RESOURCE_GROUP` / `GHCP_EXISTING_SUBNET_NAMES` | 空 | 复用已有 VNet（第 9 节） |
| `GHCP_EXISTING_PRIVATE_DNS_ZONE_IDS` | `{}` | 复用已有私有 DNS 区域 `{ "acr", "keyVault", "mysql", "file" }`（资源 ID；`file` 即 `privatelink.file.core.windows.net`，只在共享诊断打开时使用） |
| `GHCP_INTERNAL_ALLOWED_CIDRS` | VNet 地址空间 | SSO / Console 内部负载均衡与 NetworkPolicy 放行的管理网段（逗号分隔，例如 VPN 地址池） |

### 3.3 AKS

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `GHCP_KUBERNETES_VERSION` | 平台默认 | 生产请固定（`az aks get-versions --location <地域> --subscription "$SUB"`） |
| `GHCP_AVAILABILITY_ZONES` | `["1","2","3"]` | `[]` 表示不使用可用区（磁盘随之用 LRS） |
| `GHCP_SYSTEM_NODE_VM_SIZE` / `GHCP_SYSTEM_NODE_COUNT` | `Standard_D2s_v5` / `2` | system 池（只跑 kube-system） |
| `GHCP_USER_NODE_VM_SIZE` / `GHCP_USER_NODE_MIN_COUNT` / `GHCP_USER_NODE_MAX_COUNT` | `Standard_D4s_v5` / `2` / `5` | user 池（自动伸缩） |
| `GHCP_NETWORK_DATAPLANE` / `GHCP_NETWORK_POLICY` | `cilium` / `cilium` | 网络策略引擎创建后不能更换 |
| `GHCP_AKS_OUTBOUND_TYPE` | `userAssignedNATGateway` | 走客户防火墙时 `userDefinedRouting` |
| `GHCP_PRIVATE_CLUSTER` | `false` | 私有集群：hook 必须在 VNet 内（跳板机 / 自托管流水线 / VPN）运行 |
| `GHCP_API_SERVER_AUTHORIZED_IP_RANGES` | `[]` | 非私有集群时限制 API server 来源（建议填运维出口）。设置后，本模板创建的 NAT Gateway 出口 IP 会自动加入（节点经它访问 API server）；复用已有 NAT / 防火墙时须自行加入其出口 IP。运维机经 Global Secure Access、企业代理或 VPN 访问时，API server 看到的来源地址不是本机查到的公网出口 IP，须按实际来源配置，否则 `kubectl` 连接被拒 |
| `GHCP_DISABLE_LOCAL_ACCOUNTS` / `GHCP_AKS_ADMIN_GROUP_OBJECT_IDS` | `false` / `[]` | 集群始终启用 Entra ID + Azure RBAC；禁用本地账户时 hook 需要 kubelogin |
| `GHCP_GRANT_DEPLOYER_AKS_ADMIN` | `true` | 给执行部署的身份授予 AKS RBAC Cluster Admin（hook 部署应用需要） |
| `GHCP_UPGRADE_CHANNEL` / `GHCP_NODE_OS_UPGRADE_CHANNEL` | `none` / `None` | 自动升级默认关闭；开启时在周末维护窗口进行。SSO / Login / Console 是单副本，节点排空时各有短暂中断 |
| `GHCP_DISK_SKU_NAME` | 自动 | 有可用区时 `Premium_ZRS`，否则 `Premium_LRS`（第 10 节） |
| `GHCP_EXISTING_AKS_NAME` / `GHCP_EXISTING_AKS_RESOURCE_GROUP` / `GHCP_EXISTING_AKS_CONTROL_PLANE_PRINCIPAL_ID` | 空 | 复用已有 AKS（第 9 节） |

### 3.4 MySQL、ACR、Key Vault、监控

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `GHCP_MYSQL_SKU_TIER` / `GHCP_MYSQL_SKU_NAME` | `GeneralPurpose` / `Standard_D2ads_v5` | Burstable 不支持高可用、CPU 积分耗尽会限速，只用于测试 |
| `GHCP_MYSQL_VERSION` | `8.4` | 默认 8.4（LTS）。`8.0.21`（8.0 系列）在 Azure 的标准支持到 2027-01-31，之后自动进入按 vCore·小时**收费**的 Extended Support；已在 8.0 上的服务器可以原地主版本升级到 8.4。本项目的资格测试一直使用 MySQL 8.4 |
| `GHCP_MYSQL_HA` | `ZoneRedundant` | `Disabled` / `SameZone` / `ZoneRedundant` |
| `GHCP_MYSQL_STORAGE_GB` / `GHCP_MYSQL_BACKUP_RETENTION_DAYS` / `GHCP_MYSQL_GEO_BACKUP` | `64` / `14` / `false` | 存储自动扩容；异地备份创建后不能改 |
| `GHCP_MYSQL_ADMIN_LOGIN` | `ghcpadmin` | 管理员登录名 |
| `GHCP_MYSQL_ADMIN_PASSWORD` | preprovision 生成 | 只在本机 azd 环境与 Key Vault（`mysql-admin-password`）中 |
| `GHCP_MYSQL_TRUST_FUNCTION_CREATORS` | `true` | 第 5.3 节 |
| `GHCP_MYSQL_MODE` | `auto-migrate` | `dba-schema` = 方式 B（DBA 预建表） |
| `GHCP_MYSQL_BOOTSTRAP` / `GHCP_MYSQL_PROXY_USER` / `GHCP_MYSQL_PROXY_USER_HOST` | `true` / `ghcp_proxy` / `%` | 账号初始化 Job；第 5.3 节 |
| `GHCP_ACR_PUBLIC_NETWORK_ACCESS` | `false` | 关闭时 ACR 数据面命令只能在 VNet 内执行（`az acr import` 不受影响） |
| `GHCP_DOCKERHUB_USERNAME` / `GHCP_DOCKERHUB_TOKEN` | 空 | 可选：Docker Hub 账号，避免匿名拉取限额（只从环境变量读取） |
| `GHCP_KEY_VAULT_ALLOWED_IP_RANGES` | `[]` | 允许访问 Key Vault 数据面的运维出口 IP（默认仅私有终结点） |
| `GHCP_KEY_VAULT_PURGE_PROTECTION` | `true` | 开启后不能关闭 |
| `GHCP_GRANT_DEPLOYER_KEY_VAULT_ACCESS` / `GHCP_DEPLOYER_PRINCIPAL_TYPE` | `false` / `User` | 部署身份的 Key Vault Secrets Officer；流水线（服务主体）部署时类型设为 `ServicePrincipal` |
| `GHCP_LOG_RETENTION_DAYS` / `GHCP_LOG_DAILY_QUOTA_GB` | `30` / `-1` | Log Analytics |
| `GHCP_ENABLE_CONTAINER_INSIGHTS` / `GHCP_ENABLE_MANAGED_PROMETHEUS` / `GHCP_ENABLE_GRAFANA` / `GHCP_ENABLE_AKS_AUDIT_LOGS` | `true` / `false` / `false` / `false` | 四个服务没有 `/metrics`，托管 Prometheus 只有集群指标 |

### 3.5 应用渲染（不进入 Bicep）

| 环境变量 | 说明 |
| --- | --- |
| `GHCP_SSO_PUBLIC_BASE_URL` | 覆盖 SSO 对外地址（默认：公网模式 `https://<主机名>`，否则 `http://<SSO 内部负载均衡 IP>:7001`） |
| `GHCP_GITHUB_API_BASE_URL` | 经出口网关访问 GitHub API 时填写（Proxy 与 SSO 用同一个值） |
| `GHCP_PROXY_CONFIG_OVERRIDES` | JSON 对象，覆盖 `ghcp-proxy-config` 中的非机密键，例如 `{"POOL_INFERENCE_TIMEOUT_SECONDS":"600"}`；机密键被拒绝。Claude Code auto mode 分类器的 `PROXY_SAFEGUARDS_MODE` / `PROXY_SAFEGUARDS_CLASSIFIER_MODEL` / `PROXY_SAFEGUARDS_TIMEOUT_SECONDS` 不写时用代码默认（`classifier`、自动选型、`25` 秒），需要改时写在这里 |
| `GHCP_ENABLE_NETWORK_POLICY` | 默认在集群有策略引擎时启用 `components/network-policy` 与 Azure 补充策略 |
| `GHCP_LITELLM_NAMESPACE` / `GHCP_LITELLM_POD_LABEL` | NetworkPolicy 中放行访问 Proxy 的 LiteLLM（同集群时）；标签默认 `app=litellm`（LiteLLM AKS 模板） |
| `GHCP_PROXY_ILB` / `GHCP_PROXY_ILB_ALLOWED_CIDRS` | 启用 Proxy 内部负载均衡（LiteLLM 在另一个集群）；来源只能是 LiteLLM 节点子网 |
| `GHCP_ALLOW_AZD_DOWN` | 允许 `azd down`（第 8.5 节） |
| `GHCP_ENTERPRISE_REGISTRY_FILE` | 多企业：运维维护的 registry JSON 文件路径（绝对路径，或相对 `deploy/azure`；放在私有位置，不入库）。为空 = 只有 `default`（第 8.6 节） |

### 3.6 公网访问开关

`GHCP_PUBLIC_ACCESS`（JSON，默认 `{"sso":false,"console":false,"litellm":false,"allowedSourceCidrs":[]}`），以及 `GHCP_APPGW_MIN_CAPACITY` / `GHCP_APPGW_MAX_CAPACITY`（`1` / `4`）、`GHCP_APPGW_IDLE_TIMEOUT_MINUTES`（`15`）。见第 7 节。

### 3.7 Proxy 错误诊断与数据卷

“是否收集诊断”和“诊断放在哪里”是两个独立的显式开关（第 10.1 节）。

| 环境变量 | 默认 | 进入 | 说明 |
| --- | --- | --- | --- |
| `GHCP_PROXY_ERROR_DIAGNOSTICS` | 未设置 = `false` | 渲染 | 写入 `PROXY_ERROR_DIAGNOSTICS_ENABLED`（base 默认 `false`；代码自身默认 `true`）。未设置时沿用 `GHCP_PROXY_CONFIG_OVERRIDES` 中的 `PROXY_ERROR_DIAGNOSTICS_ENABLED`（旧环境的写法），两者都设置且不一致时报错。诊断默认脱敏（`PROXY_ERROR_DIAGNOSTICS_REDACT=true`） |
| `GHCP_PROXY_SHARED_DIAGNOSTICS` | `false` | Bicep + 渲染 | `true`：创建诊断存储账户（Azure Files NFS 4.1、SSD、私有终结点），所有 Proxy 副本挂载同一个共享，Console 看到全部副本的诊断。`false`：每个 Pod 自己的 emptyDir（多副本时 Console 只看到响应它的那个 Pod）。改动后先 `azd provision` 再部署 |
| `GHCP_PROXY_DIAGNOSTICS_SHARE_GB` | `32` | Bicep | 共享的预置容量（GiB，32–1024）。SSD Provisioned v2 按预置容量计费，最小 32；可以随时调大 |
| `GHCP_DIAGNOSTICS_STORAGE_SKU_NAME` | 自动 | Bicep | 有可用区时 `PremiumV2_ZRS`，否则 `PremiumV2_LRS`（NFS 只在 SSD 上提供） |
| `GHCP_PROXY_DATA_SIZE_LIMIT` | `1Gi` | 渲染 | Proxy `data` emptyDir 的 `sizeLimit`（`Mi` / `Gi`）。base 为 `256Mi`，与诊断默认上限 250 MiB 几乎相等，写满时 Pod 会被驱逐 |

`PROXY_ERROR_DIAGNOSTICS_SHARED`、`PROXY_INSTANCE_ID`、`PROXY_ERROR_DIAGNOSTICS_DIR` 由部署决定，写在 `GHCP_PROXY_CONFIG_OVERRIDES` 中会被拒绝。

## 4. 部署步骤

在 `deploy/azure` 目录中执行（示例为 bash；PowerShell 同理）。不要把实际值写进脚本或提交。

```bash
cd deploy/azure
SUB=<订阅 ID>
az account show --subscription "$SUB" -o table         # 确认登录的租户与订阅

azd env new <环境名>                                   # 例如 ghcp-prod；只用于命名
azd env set AZURE_SUBSCRIPTION_ID "$SUB"
azd env set AZURE_LOCATION <地域>

# 企业变量（第 3.1 节；GHE.com 用 GHCP_GHE_SUBDOMAIN 代替 SHORTCODE）
azd env set GHCP_GITHUB_HOSTING github.com
azd env set GHCP_ENTERPRISE_SLUG <slug>
azd env set GHCP_ENTERPRISE_SHORTCODE <shortcode>
azd env set GHCP_POOL_ACCOUNT_EMAIL_DOMAIN <池账号邮箱域名>
azd env set GHCP_POOL_WARMUP_MODEL <模型>
# 按需：网段、副本数、MySQL SKU / HA、私有集群、复用 VNet / AKS、公网开关……

azd provision
```

`azd provision` 依次执行：

1. **preprovision**：检查工具；确认 `AZURE_SUBSCRIPTION_ID` 已显式设置；校验 `GHCP_PUBLIC_ACCESS`；生成 MySQL 管理员密码（写入本机 azd 环境）。
2. **Bicep**：创建第 1 节的资源（约 20–40 分钟，MySQL 区域冗余高可用与 AKS 最慢）。
3. **postprovision**：
   - `az acr import --subscription ...` 把四个镜像按 digest 复制到 ACR 的 `ghcp/<服务>:multi-ea1a29e-amd64-r4`（服务端复制）；
   - 在 Key Vault 中生成缺少的机密（第 5.1 节；已存在的不动）；
   - 列出还需要运维写入的机密；
   - 渲染本环境的 overlay，连接集群（凭据写入 `deploy/azure/.kube/<集群>.config`，所有 kubectl 调用显式带 `--kubeconfig` 与 `--context`，**不读写 `~/.kube/config`**），运行 MySQL 账号初始化 Job；
   - `GHCP_CONFIG_APPROVED` 不是 `true` 时**不部署应用**，只打印配置摘要。

然后：

4. 写入运维机密（第 5.2 节）。
5. 核对摘要中的企业身份字段、池配置指纹参数、`SSO_PUBLIC_BASE_URL` 与 GitHub SAML 地址（这些字段有数据后不能改，新部署指南第 4.7 节），确认后：

   ```bash
   azd env set GHCP_CONFIG_APPROVED true
   pwsh ./hooks/deploy-app.ps1          # 或 azd hooks run postprovision（会重新执行全部 postprovision 步骤，均可重复）
   ```

   `deploy-app.ps1` 渲染 overlay、离线检查（除启动门禁脚本外不允许残留 `REPLACE_`）、`kubectl apply -k`，等待四个 Deployment 就绪。

为什么不用 azd 的 AKS 服务部署（`services: host: aks`）：它会把集群凭据合并进操作者默认的 kubeconfig 并切换当前上下文；这里要求部署过程不改动操作者已有的 kubeconfig 和上下文，所以应用部署放在 hook 中、使用独立的 kubeconfig 文件。

## 5. 机密与 MySQL

### 5.1 Key Vault 中的机密

| Key Vault 机密 | 同步为 | 来源 | 使用者 |
| --- | --- | --- | --- |
| `ghcp-internal-api-token` | `ghcp-internal/INTERNAL_API_TOKEN` | postprovision 生成 | 四个服务 |
| `ghcp-session-secret` | `ghcp-internal/SESSION_SECRET` | postprovision 生成 | SSO、Console |
| `ghcp-proxy-api-key` | `ghcp-proxy/API_KEY` | postprovision 生成 | Proxy；**只配置给 LiteLLM**（`GHCP_PROXY_API_KEY`） |
| `ghcp-mysql-url` | `ghcp-proxy/MYSQL_URL` | postprovision 生成（与 `ghcp-mysql-proxy-password` 成对） | Proxy |
| `ghcp-mysql-proxy-password` | — | postprovision 生成 | MySQL 账号初始化 Job |
| `mysql-admin-password` | — | Bicep 写入（值来自 preprovision） | DBA、账号初始化 Job |
| `ghcp-sso-default-user-password` | `ghcp-sso/SSO_DEFAULT_USER_PASSWORD` | postprovision 生成 | SSO |
| `ghcp-scim-token` | `ghcp-sso/SCIM_TOKEN` | **运维写入** | SSO |
| `ghcp-copilot-seat-pat` | `ghcp-sso/GITHUB_COPILOT_SEAT_PAT` | **运维写入** | SSO |
| `ghcp-saml-idp-cert` / `ghcp-saml-idp-key` | `ghcp-sso-saml/idp-cert.pem`、`idp-key.pem` | **运维写入**（自己维护的 SAML 签名证书与私钥） | SSO |
| `ghcp-public-tls`（或 `certificateNames` 中的名字） | — | **运维写入**（公网模式） | App GW |
| `ghcp-ent-<id>-*` | 文件 `/run/secrets/<id>/*` | registry 中其他企业的机密（第 8.6 节） | SSO（`sso.*`）、Proxy（Models token） |

- 生成类机密只在内存中生成，经 ARM 控制面（`az resource create --subscription ...`）写入，不出现在 azd 环境、日志或仓库中；重复执行不会轮换已有值。
- 控制面写入不受 Key Vault 网络规则限制，所以私有的 vault 也能在 VNet 外写入；读取值（数据面）只能在 VNet 内或经 `GHCP_KEY_VAULT_ALLOWED_IP_RANGES`。
- MySQL 管理员密码是唯一保存在本机的机密（azd 在执行 hook 之前就要读取 Bicep 参数，旧版 PostgreSQL 部署也是同样做法）：`.azure/<环境>/.env` 不入库；账号初始化完成后可以在门户重置管理员密码并更新 Key Vault 中的 `mysql-admin-password`，再从 azd 环境中删除。

### 5.2 写入运维机密

```powershell
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-scim-token -Prompt
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-copilot-seat-pat -Prompt
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-saml-idp-cert -File <证书 PEM>
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-saml-idp-key -File <私钥 PEM>
# 公网模式的 TLS 证书（不带密码的 PFX）。也可以在 VNet 内：
#   az keyvault certificate import --vault-name <vault> --name ghcp-public-tls --file <pfx> --subscription "$SUB"
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-public-tls -File <PFX> -Base64 -ContentType application/x-pkcs12
```

`Set-GhcpSecret.ps1` 从当前 azd 环境读取订阅和 Key Vault 资源 ID，值经安全提示或文件读入，不出现在命令行和 shell 历史中。需要资源组上的 Contributor（或 Key Vault Contributor）。

SSO 的 Pod 在 `ghcp-scim-token` 等机密写入之前停在 `ContainerCreating`（CSI 挂载失败会自动重试）。

### 5.3 MySQL：账号、方式 A / B 与 `log_bin_trust_function_creators`

- 库 `ghcp_proxy`（utf8mb4 / `utf8mb4_0900_ai_ci`）由 Bicep 创建；服务器参数 `require_secure_transport=ON`、`character_set_server=utf8mb4`、`collation_server=utf8mb4_0900_ai_ci`、`log_bin_trust_function_creators=ON`。
- **账号初始化 Job**（`k8s/mysql-bootstrap`，postprovision 运行，可重复执行）：以管理员经 TLS（完整校验证书链与主机名，CA 与 Proxy 相同）连接，确认库是 utf8mb4，创建 / 更新 `ghcp_proxy`（`REQUIRE SSL`，密码 = Key Vault 中的 `ghcp-mysql-proxy-password`），授权：
  - 方式 A（默认）：`SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, TRIGGER`（与 Kubernetes README 第 3.2 节一致），Proxy 首次启动自己建表；
  - 方式 B（`GHCP_MYSQL_MODE=dba-schema`）：只授 DML；DBA 用管理员执行本版本的 `scripts/proxy-mysql-initial.sql`（utf8mb4 会话），再 `GRANT TRIGGER ON ghcp_proxy.proxy_accounts`；渲染时自动启用 `components/mysql-dba-schema`。
  - 账号来源默认 `%`（私有终结点之后只有 VNet 内可达）；要收紧时先用 `SELECT host FROM information_schema.processlist` 确认 MySQL 看到的来源地址，再设置 `GHCP_MYSQL_PROXY_USER_HOST`（`a.b.c.d/掩码` 形式）。
- **`log_bin_trust_function_creators` 的取舍**：Azure 灵活服务器的二进制日志始终开启且固定为 ROW 格式，该参数在灵活服务器上默认就是 `ON`（Microsoft Learn《Server parameters》）。MySQL 关闭它的目的是防止非 SUPER 账号创建的函数 / 触发器在基于语句的复制中产生不确定结果；ROW 格式下这一风险不存在，所以保持 `ON` 是官方推荐值，也是方式 A 中 Proxy 账号（无 SUPER）创建 `user_pool_credential_fence` 触发器的前提。仍然可以设 `GHCP_MYSQL_TRUST_FUNCTION_CREATORS=false` 并使用方式 B：触发器由 DBA 以管理员身份创建，运行账号没有任何 DDL 权限（权限最小，但每次版本升级若有表结构变化都需要 DBA 执行脚本）。账号初始化 Job 在方式 A 且该参数为 `OFF` 时直接失败并给出原因。
- **TLS**：`MYSQL_SSL_MODE=verify-ca`（base 默认），CA 为 `components/azure-aks/mysql-ca` 中的 DigiCert Global Root G2 与 Microsoft RSA Root Certificate Authority 2017（Microsoft Learn TLS 文档要求两者合并使用；指纹见该目录的 README）。`verify-ca` 不校验主机名（Proxy 的已知行为）。
- **备份与高可用**：自动备份保留 14 天，支持时间点还原；默认区域冗余高可用（主备在不同可用区，故障自动切换，连接地址不变；切换期间连接中断约一到两分钟，Proxy 的 `/readyz` 会短暂失败、只摘流量不重启）。异地冗余备份按需开启。

## 6. 部署后

1. **初始化 Console**（之前不要开放 Console）：

   ```bash
   kubectl --kubeconfig .kube/<集群>.config --context <上下文> -n ghcp port-forward svc/ghcp-console 7004:7004
   ```

   浏览器打开 `http://127.0.0.1:7004` → **Initialize Console**。之后管理员从管理网段访问 `http://<Console 内部负载均衡 IP>:7004`，或公网模式下的 `https://<Console 主机名>`。
2. **GitHub SAML**（新部署指南第 6 节）：Sign on URL `<SSO_PUBLIC_BASE_URL>/sso`，Issuer `<SSO_PUBLIC_BASE_URL>/metadata`，证书为 `ghcp-saml-idp-cert` 的内容。`SSO_PUBLIC_BASE_URL` 必须同时能被管理员浏览器和 Login Pod 访问：仅内网时是 SSO 内部负载均衡地址（管理员需在 VPN / 管理网段内），公网模式时是 SSO 主机名。
3. **SCIM、席位、开池**：按新部署指南第 6、7 节；Ready idle target 保持 0，直到 SAML / SCIM / 席位验证通过，再小规模开池。
4. **LiteLLM 接入**（新部署指南第 8 节），`GHCP_POOL_API_BASE` 与 `GHCP_POOL_API_BASES`：
   - LiteLLM 在同一个 AKS 集群：`http://ghcp-proxy.ghcp.svc.cluster.local:3000`；设置 `GHCP_LITELLM_NAMESPACE`（及 `GHCP_LITELLM_POD_LABEL`）后重新部署，NetworkPolicy 只放行它；
   - LiteLLM 在同一 VNet / 对等 VNet 的另一个集群：`GHCP_PROXY_ILB=true`、`GHCP_PROXY_ILB_ALLOWED_CIDRS=<LiteLLM 节点子网>`，地址 `http://<Proxy 内部负载均衡 IP>:3000`；
   - LiteLLM 在本地机房或其他云（经 VPN / ExpressRoute / Private Link 互联）：Azure 侧同上，来源网段与互联要求见 [internal-access-design.md](internal-access-design.md)；
   - `GHCP_PROXY_API_KEY` 为 Key Vault 中的 `ghcp-proxy-api-key`（在 VNet 内读取，或由 LiteLLM 的 Key Vault 集成引用）。
5. **出口 IP**：把 `NAT_EGRESS_IP` 加入 GitHub 企业的 IP 允许列表（如启用）。
6. **机密轮换**：用 `Set-GhcpSecret.ps1` 写入新值；CSI 驱动 2 分钟内更新挂载文件与同步的 Secret，但环境变量在 Pod 重启后才变化：

   ```bash
   kubectl --kubeconfig .kube/<集群>.config --context <上下文> -n ghcp rollout restart deployment/ghcp-sso
   ```

   `ghcp-proxy-api-key` 轮换需要同时更新 LiteLLM；`ghcp-mysql-url` 轮换需要先改 MySQL 账号密码（重跑账号初始化 Job：删除两个 `ghcp-mysql-*` 机密后 `azd hooks run postprovision`）。
7. **改配置**：改 azd 环境中的值（例如公网开关、`GHCP_PROXY_CONFIG_OVERRIDES`）后 `azd provision` 或 `azd hooks run postprovision`。渲染脚本把每个服务读取的 ConfigMap 值的哈希写进 Pod 模板注解 `ghcp.azure/config-hash`，所以只有值变化的服务滚动更新（例如打开 Console 公网访问只重启 Console，使新的 `CONSOLE_PUBLIC_BASE_URL` 生效）；其余服务不受影响。

## 7. 公网访问开关

默认仅内网。打开后创建 Application Gateway WAF_v2（公网 IP + 私网前端）、每个端点的 WAF 策略和 HTTPS 监听器；后端是内部负载均衡 IP，后端服务始终没有公网地址。详细设计见 [public-access-design.md](public-access-design.md)；不开公网时的完整方案（LiteLLM 接入、出站、管理端访问、SSO 地址、明文链路）见 [internal-access-design.md](internal-access-design.md)。

```bash
# 先把证书写入 Key Vault（第 5.2 节），再：
azd env set GHCP_PUBLIC_ACCESS '{"sso":false,"console":true,"litellm":false,"allowedSourceCidrs":["203.0.113.0/24"],"hostNames":{"console":"console.example.com"}}'
azd provision
# 输出 APPGW_PUBLIC_IP：在公网 DNS 中把 Console 主机名指向它。SSO 通常不需要对外（设计文档第 2.1 节）；确需开放时 SSO 地址变化后同步 GitHub SAML 设置
```

| 键 | 说明 |
| --- | --- |
| `sso` / `console` / `litellm` | 三个推荐可开放端点的开关 |
| `proxy` | 默认 `false`，不推荐：持有共享 `API_KEY` 的任何人都能冒用任意身份。需要 `proxyAllowedSourceCidrs`（LiteLLM 出口 IP），建议 `proxyClientCaCertificate`（App GW mutual TLS），见设计文档第 4 节 |
| `proxyAllowedSourceCidrs` / `proxyClientCaCertificate` | Proxy 的来源允许列表（必填）；签发 LiteLLM 客户端证书的 CA（公开证书的 base64） |
| `allowedSourceCidrs` | 来源允许列表（VNet 总是放行）；Console 只能用允许列表 |
| `litellmAllowedSourceCidrs` | LiteLLM 单独的来源列表 |
| `ssoAllowAnySource` / `litellmAllowAnySource` | 显式同意对任意来源开放 |
| `hostNames` / `certificateNames` | 对外主机名；Key Vault 中的证书名（默认 `ghcp-public-tls`） |
| `litellmBackend` | `{ address, port, probePath }`，LiteLLM 的内部负载均衡。该 Service 需要注解 `service.beta.kubernetes.io/azure-load-balancer-tcp-idle-timeout: "15"`：Azure 负载均衡默认 4 分钟空闲即重置连接，会截断长时间没有输出的非流式请求（设计文档第 7 节；Proxy 的内部负载均衡已设置） |
| `litellmAllowedPathPrefixes` | LiteLLM 放行的路径前缀 |
| `wafMode` | `Prevention`（默认）/ `Detection` |
| `splitHorizonDns` | 默认 `true`：VNet 内把对外主机名解析到 App GW 私网前端 |

**关闭**：把端点设为 `false` 后 `azd provision` 会移除对应监听器（关闭 Proxy 时 postprovision 同时删除 Proxy 的内部负载均衡及其 NetworkPolicy，除非设置了 `GHCP_PROXY_ILB`）。该端点的 split-horizon 私有 DNS 区域（与主机名同名）不会自动删除，VNet 内该主机名仍解析到 App GW 私网前端（无监听器，返回 404）；需要时先删除区域的 VNet 链接再删除区域。三个都关闭后，增量部署**不会删除**已有的 App GW、公网 IP 与 WAF 策略，需要手工删除：

```bash
RG=<资源组>; ENV=<环境名>
az network application-gateway delete --resource-group "$RG" --name "agw-$ENV" --subscription "$SUB"
az network public-ip delete --resource-group "$RG" --name "pip-agw-$ENV" --subscription "$SUB"
for p in default sso console litellm proxy; do
  az network application-gateway waf-policy delete --resource-group "$RG" --name "waf-$ENV-$p" --subscription "$SUB"
done
```

## 8. 运维

### 8.1 升级到新版本

1. 读新版本的发布说明与升级指南（是否有数据库迁移、是否要求停机）。
2. 备份（第 8.3 节）。
3. 同一个提交中更新 `deploy/kubernetes/base/kustomization.yaml` 的四个 digest 与本目录的 `images.json`（`azure.test.mjs` 校验两者与发布记录一致）。
4. `azd hooks run postprovision`：复制新镜像、重新渲染并部署。Proxy 逐个替换；SSO、Login、Console 是 `Recreate`，各有几十秒不可用。

### 8.2 扩缩容

- Proxy：`azd env set GHCP_PROXY_REPLICAS <n>` 后 `pwsh ./hooks/deploy-app.ps1`。核对 MySQL `max_connections`（`(n + 1) × MYSQL_CONNECTION_LIMIT`）。
- 节点：user 池自动伸缩（`GHCP_USER_NODE_MIN_COUNT` / `MAX_COUNT`）。
- SSO、Login、Console 只能 1 个副本（SQLite / JSON 文件）。
- Proxy 多于 1 个副本且收集错误诊断时，打开共享诊断（第 10.1 节），否则 Console 只看到其中一个 Pod 的诊断。

### 8.3 备份

- MySQL：自动备份 + 时间点还原（`az mysql flexible-server restore ... --subscription "$SUB"`）；升级前另做一次 `mysqldump --single-transaction`（在 VNet 内）。
- SSO / Login / Console 的数据盘：Azure Disk 快照（`az snapshot create --source <磁盘 ID> --subscription "$SUB" ...`），一致的 SQLite 快照需要先把对应 Deployment 缩到 0。StorageClass 的回收策略是 `Retain`：误删 PVC 时磁盘保留。
- 同时保存镜像 digest 与渲染出的清单（`.generated/<环境>/` 可重新生成）。

### 8.4 日志

Container Insights（`ContainerLogV2`）、AKS / MySQL 指标、App GW 访问与防火墙日志都在 Log Analytics。需要审计时开启 `GHCP_ENABLE_AKS_AUDIT_LOGS`（只含写操作，注意日志量）；MySQL 慢查询 / 审计日志需在服务器参数中开启后再加诊断类别。

### 8.5 删除

`azd down` 会删除资源组及其中的 MySQL 和数据盘，predown hook 默认拒绝；确认已备份后 `azd env set GHCP_ALLOW_AZD_DOWN true`。复用 VNet / AKS 的环境永远拒绝（见第 9 节）。Key Vault 开启了清除保护，删除后在保留期内同名 vault 不能重建。

### 8.6 多企业：新增、轮换、移除

`default` 企业始终由环境变量定义，机密名不变（第 5.1 节）。其他企业写在运维维护的 registry 文件中（格式见 [registry 配置参考](../../docs/multi-enterprise-registry.md)，本部署的示例见 [`enterprise-registry.azure.example.json`](enterprise-registry.azure.example.json)），用 `GHCP_ENTERPRISE_REGISTRY_FILE` 指向它。registry 本身不含机密，可以放在客户的私有仓库中。

**依据代码确认的事实**（`src/packages/shared/src/enterprise/`）：

| registry 字段 | 读取的服务 | 容器内文件（本部署约定） | Key Vault 机密 | 必需 | 来源 |
| --- | --- | --- | --- | --- | --- |
| `sso.signingCert` | SSO | `/run/secrets/<id>/idp-cert.pem` | `ghcp-ent-<id>-saml-idp-cert` | 是 | 运维（该企业**独立**的 SAML 证书） |
| `sso.signingKey` | SSO | `/run/secrets/<id>/idp-key.pem` | `ghcp-ent-<id>-saml-idp-key` | 是 | 运维 |
| `sso.sessionSecret` | SSO | `/run/secrets/<id>/session-secret` | `ghcp-ent-<id>-session-secret` | 是 | postprovision 生成 |
| `sso.scimToken` | SSO | `/run/secrets/<id>/scim-token` | `ghcp-ent-<id>-scim-token` | 是 | 运维 |
| `sso.seatPat` | SSO | `/run/secrets/<id>/seat-pat` | `ghcp-ent-<id>-copilot-seat-pat` | 是 | 运维 |
| `sso.defaultUserPassword` | SSO | `/run/secrets/<id>/default-user-password` | `ghcp-ent-<id>-sso-default-user-password` | 是（账号池要求 ≥16 字符） | postprovision 生成 |
| `modelsAdmin.copilotToken` | Proxy | `/run/secrets/<id>/models-admin-copilot-token` | `ghcp-ent-<id>-models-admin-copilot-token` | 否 | 运维 |

- 这是 registry 中全部 7 个机密字段（`registryFields.ts`）；SSO 读 `sso.*`（`sso/src/enterprises.ts`），Proxy 只读 `modelsAdmin.copilotToken`（`proxy/src/enterprises.ts`），**Login 不读任何机密**。`{"file"}` 必须是绝对路径（`secrets.ts`）。
- 企业 ID 规则 `^[a-z][a-z0-9-]{0,30}[a-z0-9]$`（`scope.ts`），也满足 Key Vault 机密名规则（字母数字和短横线，≤127）；最长的名字约 70 个字符。
- 本部署只接受 `{"file": "/run/secrets/<id>/<文件名>"}` 形式的引用：每个企业的机密不经过环境变量，也不允许指向别的企业的目录。registry 中不能写 `default`。
- 渲染结果：registry 作为 ConfigMap（名字带内容哈希）只读挂载到 Proxy、SSO、Login 的 `/etc/ghcp-registry/enterprise-registry.json`，三者的 ConfigMap 中设置 `ENTERPRISE_REGISTRY_FILE`；SSO 为每个企业挂载一个 SecretProviderClass（`ghcp-sso-ent-<id>`，只含 `sso.*` 的 6 个文件），Proxy 只为配置了 Models token 的企业挂载 `ghcp-proxy-ent-<id>`；Login、Console 不挂载任何企业机密。

**部署前的检查**（渲染脚本与 hook，失败即停止）：未知字段；ID 不合规或重复；registry 中出现 `default`；缺少必需的机密引用；`{"env"}` 引用或路径不符合约定；github.com 企业缺少 `github.shortcode` 或 `github.slug`；GHE.com 企业缺少 `github.slug`、设置了 shortcode、`apiBaseUrl` / `copilotApiBaseUrl` 不在同一个 `<子域>.ghe.com` 下；缺少 `pool.accountDomain`，或 slug / `accountDomain` 与其他企业（含 `default`）重复；各企业 `initialMaxAccounts` 之和超过 10000；`login.ssoLoginUrl` 与 `SSO_PUBLIC_BASE_URL` 不一致（建议省略，Login 按 `<SSO_PUBLIC_BASE_URL>/enterprises/<id>/login` 推导）。`deploy-app.ps1` 还会确认 registry 引用的每个 Key Vault 机密都已存在。

**新增一个企业**（作为单独的变更进行；不需要数据库迁移）：

1. GitHub 侧准备该企业的 slug（github.com 还有 shortcode）、SCIM token、席位 PAT，可选 Models 管理员 token；为它生成**独立的** SAML 签名证书和私钥。
2. 写入 Key Vault：

   ```powershell
   pwsh ./hooks/Set-GhcpSecret.ps1 -Enterprise <id> -Kind scim-token -Prompt
   pwsh ./hooks/Set-GhcpSecret.ps1 -Enterprise <id> -Kind copilot-seat-pat -Prompt
   pwsh ./hooks/Set-GhcpSecret.ps1 -Enterprise <id> -Kind saml-idp-cert -File <证书 PEM>
   pwsh ./hooks/Set-GhcpSecret.ps1 -Enterprise <id> -Kind saml-idp-key -File <私钥 PEM>
   pwsh ./hooks/Set-GhcpSecret.ps1 -Enterprise <id> -Kind models-admin-copilot-token -Prompt   # 可选
   ```

   `session-secret` 与 `sso-default-user-password` 由下一步的 postprovision 自动生成。
3. 在 registry 文件中追加该企业（从示例复制，`id`、`slug`、`shortcode`、`pool.accountDomain` 有数据后不能修改），首次使用时 `azd env set GHCP_ENTERPRISE_REGISTRY_FILE <路径>`。
4. 重新渲染并部署：`azd hooks run postprovision`（生成缺少的机密、检查、渲染、`kubectl apply`）。registry 的 ConfigMap 名字随内容变化，Proxy（逐个替换）、SSO、Login（`Recreate`）因此**滚动重启**——服务不支持热加载 registry。如需手工重启：`kubectl --kubeconfig .kube/<集群>.config --context <上下文> -n ghcp rollout restart deployment/ghcp-proxy deployment/ghcp-sso deployment/ghcp-login`。
5. GitHub 侧该企业的 SAML 设置：Sign on URL `<SSO_PUBLIC_BASE_URL>/enterprises/<id>/sso`，Issuer `<SSO_PUBLIC_BASE_URL>/enterprises/<id>/metadata`，证书为该企业的 `ghcp-ent-<id>-saml-idp-cert`。`default` 的根路径设置不变。
6. Console **Pool overview**：新企业以 `draft` 出现；处理 Blockers（例如 `sso:enterprise_secret_unconfigured:sso.signingKey`），**Edit cap**，再 **Activate**。按第 6 节小规模观察开户。

**轮换某个企业的机密**：`Set-GhcpSecret.ps1 -Enterprise <id> -Kind <kind> ... -Force`。CSI 驱动约 2 分钟内更新挂载的文件；SSO 对文件机密缓存 60 秒，所以 SCIM token、席位 PAT、session secret、池用户密码无需重启即可生效；**SAML 签名证书与私钥在 SSO 进程内缓存，轮换后需要重启 SSO**（并在 GitHub 中更新证书）；Models token 每次查询都重新读取（`docs/multi-enterprise-registry.md` 第 4 节）。轮换 session secret 会使该企业已有的 SSO 会话失效。

**停用 / 移除**：开通过账号（有池成员、SSO 用户或 Login 任务）的企业**不能**从 registry 删除，否则相关服务以 `enterprise_missing_from_registry` 启动失败；在 Console 中 **Drain**（必要时把 cap 调到最小）。只有从未产生数据的 `draft` 企业可以从 registry 删除，然后 `azd hooks run postprovision`；之后可以删除它的 `ghcp-ent-<id>-*` 机密（Key Vault 开启了软删除 / 清除保护）。

### 8.7 迁移：从原环境恢复数据

原环境（另一套 Kubernetes / Rancher 和别的 MySQL）迁移到本部署时，总体流程、备份方法和切换步骤见[迁移指南](../../docs/multi-enterprise-migrate-to-new-environment.md)，可照着执行的完整清单见[执行手册](../../docs/multi-enterprise-migrate-to-azure.md)。本节只讲 Azure 这一侧：Azure MySQL 只有私有终结点，SSO / Login 的 SQLite 文件要放进 AKS 的数据盘，所以用 `hooks/Restore-GhcpData.ps1` 在集群里完成恢复。

**1. 部署前：配置必须与原环境相同**（不一致时 Proxy 拒绝启动，或已有池账号无法登录；迁移指南第 2.1 节）

| 原环境 | 本部署 |
| --- | --- |
| `ENTERPRISE_SLUG`、`ENTERPRISE_SHORTCODE`（GHE.com 为子域） | `GHCP_ENTERPRISE_SLUG`、`GHCP_ENTERPRISE_SHORTCODE`（`GHCP_GHE_SUBDOMAIN`），`GHCP_GITHUB_HOSTING` |
| `POOL_ACCOUNT_EMAIL_DOMAIN`、`POOL_WARMUP_MODEL` | `GHCP_POOL_ACCOUNT_EMAIL_DOMAIN`、`GHCP_POOL_WARMUP_MODEL`（预热模型要更换时，把原值写进 `GHCP_PROXY_CONFIG_OVERRIDES` 的 `POOL_WARMUP_MODEL_PREVIOUS`） |
| 其他进入配置指纹的 Proxy 变量（`PROVISIONAL_LEASE_TTL_SECONDS`、`PREWARM_POLL_SECONDS`、`PREWARM_CONCURRENCY`、`POOL_LOGIN_MAX_PENDING`、`POOL_EXHAUSTED_RETRY_AFTER_SECONDS`、`POOL_REQUEST_TIMEOUT_SECONDS`） | 与 base 默认值（300、5、5、5、30、120）不同的，写进 `GHCP_PROXY_CONFIG_OVERRIDES` |
| `POOL_INFERENCE_TIMEOUT_SECONDS`（设置过时） | `GHCP_PROXY_CONFIG_OVERRIDES`，例如 `{"POOL_INFERENCE_TIMEOUT_SECONDS":"600"}` |
| `GITHUB_API_BASE_URL`（经出口网关时） | `GHCP_GITHUB_API_BASE_URL` |

不要设置 `GHCP_CONFIG_APPROVED`：恢复完成之前应用不能启动（空库启动后开池会在 GitHub 上新开账号）。

**2. 写入原环境的机密**（在第一次 `azd provision` 之前；之后写入时加 `-Force`，并且必须在应用启动之前）

```powershell
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-sso-default-user-password -Prompt   # 原 SSO_DEFAULT_USER_PASSWORD，必须相同
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-saml-idp-cert -File <原 SAML 证书 PEM>   # 沿用则 GitHub 不用换证书
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-saml-idp-key -File <原 SAML 私钥 PEM>
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-scim-token -Prompt
pwsh ./hooks/Set-GhcpSecret.ps1 -Name ghcp-copilot-seat-pat -Prompt
```

`ghcp-sso-default-user-password` 不存在时 postprovision 会随机生成一个，**与原环境不同时，每个已有池账号都无法登录**。`API_KEY`、`INTERNAL_API_TOKEN`、`SESSION_SECRET` 可以使用新生成的值（换 `API_KEY` 时同步 LiteLLM）。

**3. `azd provision`**：创建基础设施并执行 MySQL 账号初始化，应用不启动（停在第 4 步的配置摘要）。

**4. 停止原环境并备份**（迁移指南第 3 节），整理成如下目录：

```text
<备份目录>/
├── proxy.sql             mysqldump --single-transaction --routines --triggers --default-character-set=utf8mb4 --set-gtid-purged=OFF --no-tablespaces <库名>
├── sso/                  SSO 数据卷中的 sso.sqlite、sso.sqlite-wal、sso.sqlite-shm、sso-user-events.log（-wal 中可能是全部数据）
├── login/                Login 数据卷中的 login.sqlite、login.sqlite-wal、login.sqlite-shm
└── console/admins.json
```

**5. 恢复**：

```powershell
pwsh ./hooks/Restore-GhcpData.ps1 -BackupDir <备份目录>
```

脚本先校验备份（必须含触发器 `user_pool_credential_fence`），只创建 StorageClass 与 PVC，再启动一个临时 Pod（MySQL 8.4 官方镜像，按 digest 导入 ACR；Key Vault、CA 与 NetworkPolicy 同账号初始化 Job）：

- 备份经 `kubectl cp` 复制到 Pod 后逐个核对 SHA-256（网络中断时重试）；
- 去掉触发器的 `DEFINER`，以管理员账号经 TLS 导入（库重建为 utf8mb4 / `utf8mb4_0900_ai_ci`），打印表数、关键表行数和触发器；
- 文件放进 SSO / Login / Console 的数据盘，属主 1000，权限只限属主；
- 结束后删除临时 Pod。数据只经过运维机和集群。

目标库或数据盘已有数据、或应用正在运行时，脚本不做任何改动并退出；只有确认可以覆盖时才加 `-ReplaceExistingData`（先把应用缩到 0，再清空库和数据盘）。

**6. 启动**：`azd env set GHCP_CONFIG_APPROVED true`，`azd hooks run postprovision`。Proxy 取得迁移锁，把数据迁移为多企业结构并全部归入 `default`，账号池保持备份时的暂停状态。

**7. 验证后再切换**：迁移指南第 7 节（`/healthz` 为 `releaseLine: "multi"`；`schema_migrations` 有 `enterprise-v1/*`；Console 用原管理员登录，`default` 的账号数与租约与原环境相同），然后切换 GitHub SAML 与 LiteLLM（第 6 节），最后取消暂停预热。

## 9. 复用已有 VNet / AKS（与 LiteLLM 共存）

**复用 VNet**（例如 LiteLLM AKS 模板的 VNet，默认 `10.30.0.0/16`）：

```bash
azd env set GHCP_EXISTING_VNET_NAME <vnet>
azd env set GHCP_EXISTING_VNET_RESOURCE_GROUP <vnet 资源组>
# 已有子网就复用，否则在该 VNet 中新建（网段必须在 VNet 地址空间内且空闲）：
azd env set GHCP_EXISTING_SUBNET_NAMES '{"privateEndpoints":"snet-pe"}'
azd env set GHCP_AKS_SUBNET_PREFIX 10.30.8.0/22
azd env set GHCP_ILB_SUBNET_PREFIX 10.30.12.0/27
azd env set GHCP_APPGW_SUBNET_PREFIX 10.30.13.0/24
# 与 LiteLLM 共用 NAT Gateway（同一个出口 IP）：
azd env set GHCP_EXISTING_NAT_GATEWAY_ID <NAT Gateway 资源 ID>
# 该 VNet 已链接的私有 DNS 区域必须复用（同一区域对同一 VNet 只能链接一次）：
azd env set GHCP_EXISTING_PRIVATE_DNS_ZONE_IDS '{"acr":"<区域资源 ID>","keyVault":"<区域资源 ID>"}'
```

- App GW 子网：模板新建时委派给 `Microsoft.Network/applicationGateways`（订阅注册了 `EnableApplicationGatewayNetworkIsolation` 时 Azure 强制要求，未注册时也无害）。在 `GHCP_EXISTING_SUBNET_NAMES` 中复用已有的 App GW 子网时，由使用方加上这个委派，否则创建 App GW 时报 `ApplicationGatewayNetworkIsolationRequiresSubnetDelegation`。
- 网段冲突由使用方保证：`GHCP_SERVICE_CIDR` / `GHCP_POD_CIDR` 不得与 VNet、对等网络、LiteLLM 集群的 Service CIDR（LiteLLM 模板默认 `10.31.0.0/16`）重叠。
- LiteLLM 模板把 CoreDNS 的公网解析转发到外部 DNS，但对 `database.azure.com`、`azurecr.io`、`vaultcore.azure.net` 例外转给 Azure DNS；本部署使用的三个私有区域都落在这些例外中。本部署自己的集群不修改 CoreDNS。
- 模板会在 VNet 所在的资源组中创建子网、NSG 和角色分配：**这类环境绝不能用 `azd down`**（azd 会按部署涉及的资源组清理）；predown hook 会拒绝。删除时只删本部署的资源组，并手工删除新建的子网 / NSG / 角色分配。

**复用 AKS**（GHCP 与 LiteLLM 在同一个集群，LiteLLM 直接经 ClusterIP 访问 Proxy）：

```bash
azd env set GHCP_EXISTING_AKS_NAME <集群>
azd env set GHCP_EXISTING_AKS_RESOURCE_GROUP <集群资源组>
azd env set GHCP_EXISTING_AKS_CONTROL_PLANE_PRINCIPAL_ID <集群控制面标识的对象 ID>   # 可选，用于内部负载均衡子网授权
```

集群管理员事先确认（每条命令都带 `--subscription`）：

```bash
az aks update --resource-group <rg> --name <集群> --enable-oidc-issuer --enable-workload-identity --subscription "$SUB"
az aks enable-addons --resource-group <rg> --name <集群> --addons azure-keyvault-secrets-provider --subscription "$SUB"
az aks update --resource-group <rg> --name <集群> --enable-secret-rotation --subscription "$SUB"
```

- 复用 AKS 时同样需要复用它的 VNet（`GHCP_EXISTING_VNET_*`），私有终结点与内部负载均衡子网都在该 VNet 中。
- 部署身份需要该集群的 Kubernetes 管理权限（Azure RBAC 集群时为 AKS RBAC Cluster Admin，或本地管理员凭据）。
- LiteLLM 模板默认没有网络策略引擎（`networkPolicy: none`），NetworkPolicy 不会生效；渲染脚本在无法确认引擎时默认不启用 `network-policy` 组件。
- 节点池、版本、升级窗口由集群所有者管理；GHCP 的四个服务按 user 池调度。

## 10. 可用区、副本与磁盘

| 组件 | 冗余 | 影响 |
| --- | --- | --- |
| Proxy | ≥2 副本，按可用区和节点分散（都是 `ScheduleAnyway`，每个 ReplicaSet 各自分散），PDB `minAvailable: 1` | 单节点 / 单可用区故障时继续服务；租约在 MySQL，任何副本都能服务同一调用方。取值与取舍见第 10.2 节 |
| SSO、Login、Console | 1 副本（SQLite / JSON），`Recreate` | 节点故障后在其他节点重建，期间几十秒到数分钟不可用：新账号开户、Console 暂停，已有调用方的推理不受影响 |
| 数据盘 | 默认 `Premium_ZRS` | 区域冗余盘可以挂到同一地域任意可用区的节点，Pod 能跨可用区重建；`Premium_LRS` 固定在一个可用区，该区没有可用节点时 Pod 会一直 Pending。同一时刻只能挂到一个节点 |
| MySQL | 默认区域冗余高可用 | 自动故障切换；Burstable 不支持 |
| 节点池 | 跨三个可用区 | user 池最少 2 个节点，自动伸缩 |
| App GW | 跨可用区、自动伸缩（最小实例数可调） | — |
| NAT Gateway | Standard 为非可用区资源 | 需要区域级冗余时评估 StandardV2（以官方文档为准） |
| Proxy 错误诊断 | 默认每个 Pod 的 emptyDir；可选 ZRS 的 Azure Files NFS 共享 | 见第 10.1 节 |

### 10.1 Proxy 错误诊断：每个 Pod 还是共享存储

**问题**：诊断（`PROXY_ERROR_DIAGNOSTICS_DIR=/data/error-diagnostics`）默认写在每个 Proxy Pod 自己的 emptyDir 里。Console 的每次请求经 Service 落到某一个 Pod，只能看到那个 Pod 的诊断；Clear 也只清那一个 Pod。Pod 重建后诊断丢失。

**做法**（`GHCP_PROXY_SHARED_DIAGNOSTICS=true`）：

- Bicep 创建：
  - SSD 存储账户（`FileStorage`，`PremiumV2_ZRS`，Provisioned v2）；
  - NFS 4.1 共享 `ghcp-proxy-diagnostics`，预置容量 `GHCP_PROXY_DIAGNOSTICS_SHARE_GB`，最小 32 GiB；
  - 私有终结点（`file`）和 `privatelink.file.core.windows.net` 区域（或复用 `GHCP_EXISTING_PRIVATE_DNS_ZONE_IDS.file`）。
- 存储账户的安全设置：
  - 关闭公网访问；
  - 关闭共享密钥（NFS 不用密钥）；
  - 要求 NFS 传输加密；
  - 开启 7 天共享软删除。
- 渲染脚本加入 `components/azure-shared-diagnostics`：
  - 静态 PV + RWX PVC 挂载到每个 Proxy Pod 的 `/data/error-diagnostics`；
  - `PROXY_ERROR_DIAGNOSTICS_SHARED=true`，`PROXY_INSTANCE_ID` 取 Pod 名（downward API）；
  - 每个 Pod 只写 `instances/<Pod 名>/`，列表与详情读取全部子目录；
  - Clear 写共享的截止时间，任何副本处理的 Clear 都对所有副本生效。
- 是否收集仍由 `GHCP_PROXY_ERROR_DIAGNOSTICS` 决定。打开共享但不收集时渲染给出警告；收集、多副本、不共享时也给出警告。

**选型**：

| 方案 | 结论 |
| --- | --- |
| Azure Disk（含 Premium SSD v2） | 不可行：块存储，ReadWriteOnce，同一时刻只能挂到一个节点；Premium SSD v2 只有可用区内 LRS。两个分布在不同节点、不同可用区的 Pod 不能共享 |
| Azure Files SMB（账户密钥） | 不选。SMB 账户密钥挂载依赖存储账户的“共享密钥访问”。许多企业订阅用 Azure Policy 强制关闭它（测试订阅的 `StorageAccount_DisableLocalAuth_Modify` 在创建时把 `allowSharedKeyAccess` 改成 `false`，挂载报 `mount error(13): Permission denied`）。SMB 的托管标识 / 工作负载标识挂载在 AKS 上仍是预览，2026-10 的托管驱动 v1.35.10 还出现过这两种挂载都失败的回归。另外密钥要经 Key Vault 同步给 CSI 驱动，首次挂载要等 Secret 出现 |
| **Azure Files NFS 4.1，SSD Provisioned v2 ZRS**（采用） | 不用密钥，访问靠私有终结点，与“禁用本地认证”类策略兼容；有真正的 POSIX 属主与语义；ZRS 共享不绑定可用区。只有 SSD 支持 NFS：Provisioned v2 最小 32 GiB（基线 3,000 IOPS、100 MiB/s 包含在内），零售价约 $0.18/GiB·月（australiaeast）/ $0.16（malaysiawest），32 GiB 约 $5–6/月。旧的 Premium v1 最小 100 GiB（约 $22–24/月） |
| 动态供应（StorageClass `networkEndpointType: privateEndpoint`） | 不选：CSI 驱动在节点资源组里另建存储账户、私有终结点和 `privatelink.file` 区域并链接到 VNet，脱离 IaC；VNet 已链接同名区域（与 LiteLLM 等共用 VNet）时链接会失败；删除 PVC 会连同共享一起删除。改为 Bicep 创建 + 静态 PV（回收策略 `Retain`） |

**挂载与权限**：

- 传输加密：PV 设 `encryptInTransit: "true"`，节点上的 CSI 驱动经 AzNFS（stunnel）建立 TLS 隧道，挂载源显示为 `127.0.0.1:/<账户>/<共享>`。存储账户要求 NFS 传输加密，不加密的挂载会被拒绝。HTTPS-only 保持开启。
- 属主：共享为 `NoRootSquash`，驱动挂载后以 root 把挂载点改为 Pod 的 fsGroup（Proxy 为 1000）和 `mountPermissions: "0770"`（实测 `root:1000 2770`）。Proxy 以 `1000:1000` 运行，新建的目录和文件属于 `1000:1000`。只有 Proxy Pod 挂载这个共享。
- 使用驱动默认的 `hard` 挂载，不用 `soft`。实测（见下面“共享不可达时”）`soft` 在 TLS 隧道下不生效；不加密时也要约 300 秒才放弃，还需要关闭传输加密。
- `actimeo=1`：别的副本新写的诊断与 Clear 最多约 1 秒后可见。
- Proxy 只用到追加写（日志和旁边的 `.idx` 索引）、`stat`、按偏移读、按序号重命名轮换，以及“写临时文件再 rename 覆盖”的截止时间文件，不用文件锁和硬链接。共享模式下每个 Pod 只改自己的子目录，跨 Pod 的写入只有截止时间文件。

**网络**：

- 挂载由节点上的 Azure Files CSI 驱动发起（主机网络，NFS TCP 2049 到私有终结点），不是 Pod 流量，所以 NetworkPolicy 不需要为 Proxy 放行。私有终结点子网的 NSG（本模板新建时没有规则）需要允许 AKS 子网访问。
- 节点必须能解析 `<账户>.file.core.windows.net` 到私有 IP：VNet 使用自定义 DNS 时，像 MySQL / Key Vault 一样配置对 `privatelink.file.core.windows.net` 的转发。

**共享不可达时（故障注入实测，2026-12-01）**：

在一个节点上丢弃发往存储私有终结点的包，模拟共享不可达：

| 挂载 | 上游出错的请求（要写诊断） | 恢复连通后 |
| --- | --- | --- |
| TLS 隧道 + `hard`（采用） | 一直挂住，直到共享恢复（测试中超过 180 秒） | 几秒内自动完成，诊断完整写入 |
| TLS 隧道 + `soft,timeo=50,retrans=1` | 同样一直挂住（约 13 分钟，直到恢复）：NFS 客户端连的是本机 stunnel，这段连接一直正常 | 约 1 秒内自动完成 |
| 不加密 + `soft,timeo=50,retrans=1` | 约 300 秒后 `EIO`，Proxy 记日志后照常响应；排在后面的请求还要等（写入串行，实测 140 秒） | 正常 |

其他请求不受影响：
- 共享不可达期间，成功的请求（不写诊断）正常返回（实测 107 ms）。
- Proxy 保持 Ready、不重启。

上表是旧版本的结果。原因：Proxy 在请求路径上等待诊断写入完成（`recordHttpFailure` 先写后返回）。挂载参数解决不了，所以改在 Proxy 代码里：

- 失败请求最多等 `PROXY_ERROR_DIAGNOSTICS_WRITE_TIMEOUT_MS`（默认 3000 ms）。超时后照常返回上游的错误响应，diagnosticId 照常写进请求统计和错误摘要；Proxy 记一条 `diagnostic-persistence-timeout` warn，说明这条诊断可能稍后写入，也可能丢失。写入在后台继续，共享恢复后完成时记 `diagnostic-persisted-late`。
- 已有写入超时且仍未完成时，后面的失败请求不再等待，直接返回（它们的写入本来也排在卡住的那条后面）。所以共享不可达期间，只有第一个失败请求多等约 3 秒。
- 每个 Pod 在途（排队或正在写）的诊断写入最多 `PROXY_ERROR_DIAGNOSTICS_MAX_PENDING_WRITES`（默认 50）条。超出的直接丢弃，记 `diagnostic-dropped` warn，日志字段 `droppedWrites` 是累计丢弃数。内存占用因此有上限：每条记录的 body 已按 `MAX_BODY_KB` 截断，50 条约 75 MB 以内（默认 512 KiB，每条最多 3 个 body；Proxy 内存上限 1 Gi）；内存紧张时可以调小。
- 两个值都可以通过 `GHCP_PROXY_CONFIG_OVERRIDES` 设置，例如 `{"PROXY_ERROR_DIAGNOSTICS_WRITE_TIMEOUT_MS":"2000"}`。`0` 恢复旧行为（一直等）。
- 单元测试用永远不完成的写入模拟共享挂住，验证了上面三点；尚未在 Azure 上重新做故障注入。

监控上，`diagnostic-persistence-timeout` 或 `diagnostic-dropped` 出现就说明诊断目录不可用。共享出问题时仍可以：
- 关闭开关（见下），Proxy 滚动回 emptyDir；
- 或者先把 `GHCP_PROXY_ERROR_DIAGNOSTICS` 设为 `false` 停止收集。

建议对存储账户与私有终结点做可用性监控。

**读写开销、保留时长与凭据**：

旧版本的问题（生产实测，2026-12-02，2 个副本，`MAX_FILE_MB=50`、`MAX_FILES=20`、不脱敏）：Console 每次打开列表或详情，Proxy 都把所有 `instances/*/diagnostics*.log` 整个读一遍，1.6 GB 时每次列表约 12.7 秒；读写共用一个串行队列，浏览诊断期间新的失败请求要等读完才能写入并返回。5–12 MB 的失败请求（入站和上游各存一份、curl 里再各一份）几个小时就写满每个 Pod 的预算，只能保留约 5 小时。凭据 header 原样保存。

现在的做法：

- 每个日志文件旁有一个 `.idx`（每条记录一行：字节偏移、长度、列表摘要，约 350 字节），与日志一起轮转、一起清除。列表只读 `.idx`，并在进程内按文件身份缓存，之后只读新增的行；详情按偏移只读一条记录。读取不进入写入队列。
- 每个 body 最多保存 `PROXY_ERROR_DIAGNOSTICS_MAX_BODY_KB`（默认 512 KiB），保留开头和结尾各一半，中间是截断标记，`[BODY …]` 行同时给出实际大小（`observedBytes`）和保存的大小（`storedBytes`）。截断的请求 body 不再写进 curl。按默认值，一条 5–12 MB 请求的记录从约 20–50 MB 降到约 1 MB，相同预算能保留的记录数多几十倍。可通过 `GHCP_PROXY_CONFIG_OVERRIDES` 设置，例如 `{"PROXY_ERROR_DIAGNOSTICS_MAX_BODY_KB":"1024"}`。
- `Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`X-Api-Key`、`api-key`、`X-Internal-Token` 不论 `PROXY_ERROR_DIAGNOSTICS_REDACT` 取值都只保存为 `Bearer <masked sha256:xxxxxxxx>`，curl 里也一样；body 在不脱敏时仍是原文。
- 合成数据实测（本地 SSD，文件已在系统缓存；未在 Azure Files 上复测）：

  | 数据（2 个实例目录 × 20 个文件） | 旧版本列表 | 新版本列表 | 新版本打开一条详情 |
  | --- | --- | --- | --- |
  | 新格式 1.40 GB，1,400 条（索引共 0.46 MB） | 2.7–4.8 秒 | 首次 50–60 ms，之后约 30 ms | 33–50 ms（旧版本 1.8–2.5 秒） |
  | 旧格式 1.39 GB，46 条（无索引） | 2.6–4.6 秒 | 每个进程首次 0.33–0.36 秒（扫描一次），之后 20–30 ms | 45–57 ms |

  在 NFS 上，新版本列表读取的数据量从整个诊断目录降到索引文件（上例 0.46 MB），耗时主要是每个文件几次元数据往返。

**从旧版本升级**：

- 旧格式的文件不需要迁移，仍能列出和查看。每个 Proxy 进程第一次列表时按标记扫描一次没有索引的旧文件（相当于旧版本一次列表的开销），之后用缓存。
- 每个 Pod 升级后第一次写入时，如果 `diagnostics.log` 是旧格式，先把它轮转成 `diagnostics.1.log`，写入路径不扫描旧文件；最旧的一个文件因此提前一次被淘汰。
- 旧记录里的明文凭据在查看和下载时会显示为掩码，但文件仍留在共享上。滚动升级后 Pod 名都变了，旧记录全部在旧 Pod 的目录里（旧 Pod 不再写，也不会轮转），所以要么用下面“运行影响与限制”里的命令删除不属于当前 Pod 的目录，要么在 Console 执行 Clear：修改时间早于截止时间 5 分钟以上的文件之后不再读取，但不会被删除。

**运行影响与限制**：

- **Proxy Pod 的启动依赖这个共享**：kubelet 挂不上卷（存储账户、私有终结点或 DNS 故障）时，新 Pod 不会启动。已运行的 Pod 不受影响，写诊断失败只记录日志，不影响请求。滚动更新、节点故障后的重建会受影响。这是为“看到全部副本的诊断”付出的代价；共享不可用又必须扩容 / 重建 Proxy 时，临时关闭开关（见下）。
- 每个 Pod 最多写 `PROXY_ERROR_DIAGNOSTICS_MAX_FILES × PROXY_ERROR_DIAGNOSTICS_MAX_FILE_MB`（默认 5 × 50 MiB；`.idx` 另外每条记录约 350 字节）。Pod 名随每次滚动更新变化，**旧 Pod 的子目录留在共享里**：
  - Clear 只删除处理请求的 Pod 自己的文件，其余的按截止时间隐藏，不删除；
  - 渲染脚本在容量小于“2 × 副本数 × 单 Pod 上限”时警告；
  - 需要真正删除旧数据（例如诊断含敏感内容）时，在任一 Proxy Pod 中删除不属于当前 Pod 的目录（已在测试环境验证）：

  ```powershell
  kubectl --kubeconfig <kubeconfig> --context <context> -n ghcp exec deploy/ghcp-proxy -c proxy -- node -e "const fs=require('fs'),p='/data/error-diagnostics/instances',keep=process.argv.slice(1);for(const d of fs.readdirSync(p))if(!keep.includes(d))fs.rmSync(p+'/'+d,{recursive:true,force:true})" <当前 Pod 名 1> <当前 Pod 名 2>
  ```

- 共享上的数据在 Pod 重建、PVC / PV 删除后都保留，直到 Clear、上面的清理或删除存储账户。

**关闭 / 回滚**：

1. `azd env set GHCP_PROXY_SHARED_DIAGNOSTICS false`，执行 `azd provision`（或只执行 `pwsh ./hooks/deploy-app.ps1`）。Proxy 滚动回 emptyDir。
2. `deploy-app.ps1` 在滚动完成后删除 PVC 与 PV。
3. Bicep 是增量部署，存储账户、共享和私有终结点都不会被删除。确认不再需要后手工删除：

   ```powershell
   az storage account delete -g <资源组> -n <存储账户> --subscription <订阅>
   ```

   私有终结点 `pe-<存储账户>-file` 也要删除；`privatelink.file` 区域没有别的终结点使用时一并删除。
4. 重新打开时沿用同一个存储账户和共享，旧数据仍在（已在测试环境验证）。

**节点临时盘（`GHCP_PROXY_DATA_SIZE_LIMIT`）**：

- emptyDir 在节点的 OS 盘上。本模板的节点（`Standard_D2s_v5` / `D4s_v5`）没有临时盘，OS 盘为 128 GiB 托管盘。
- `sizeLimit` 是驱逐阈值，不预留空间；`1Gi` 对节点没有压力。
- 共享模式下诊断不再写 emptyDir，`data` 卷基本为空。

### 10.2 Proxy 跨可用区、跨节点分散

**问题**：原来只有一条按节点（`kubernetes.io/hostname`）、`ScheduleAnyway` 的约束，而且滚动更新时旧 Pod 也参与计数。调度第一个新 Pod 时，旧 Pod 所在节点显得“已经有了”，新 Pod 被平衡到别处（例如扩容出来的新节点）；旧 Pod 删除后第二个新 Pod 同样计入旧 Pod，结果两个新 Pod 可能落在同一个节点、同一个可用区。没有可用区约束，`ScheduleAnyway` 也只是打分偏好，更新完成后不会自己纠正。

**做法**：base（`deploy/kubernetes/base/proxy.yaml`）保留节点约束并加 `matchLabelKeys`；AKS 组件（`components/azure-aks/workload-patches.yaml`）再加一条可用区约束。渲染结果：

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: ScheduleAnyway
    labelSelector: { matchLabels: { app.kubernetes.io/name: ghcp-proxy } }
    matchLabelKeys: [pod-template-hash]
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector: { matchLabels: { app.kubernetes.io/name: ghcp-proxy } }
    matchLabelKeys: [pod-template-hash]
```

| 字段 | 取值 | 原因 |
| --- | --- | --- |
| `matchLabelKeys` | `[pod-template-hash]` | Deployment 控制器给每个 ReplicaSet 的 Pod 打上不同的 `pod-template-hash`，调度器只和同一 ReplicaSet 的 Pod 比较：第一个新 Pod 位置不限，第二个新 Pod 避开第一个所在的节点和可用区，与旧 Pod 在哪里无关。这是本次问题的主要修复。Kubernetes 1.27 起默认开启 |
| 可用区约束 | `topology.kubernetes.io/zone`，只在 AKS 组件中 | AKS 节点都带这个标签（不用可用区的节点池为 `0` 等故障域编号）。不放进 base：节点缺少约束中的任何一个 topologyKey 时，调度器对该节点的所有打散约束都不打分，没有 zone 标签的集群（kind、多数自建集群）会因此连跨节点偏好也失去 |
| 可用区 `whenUnsatisfiable` | `ScheduleAnyway` | 用 `DoNotSchedule` 时，一个可用区暂时没有容量（容量不足、配额、区域故障），或跨区节点池扩容出的节点落在已有 Pod 的可用区，第二个新 Pod 会一直 Pending，滚动更新卡住（`maxUnavailable: 0` 保证旧 Pod 继续服务，但部署脚本等待超时）。user 池是一个跨区的节点池，集群自动伸缩不能指定新节点落在哪个可用区 |
| 节点 `whenUnsatisfiable` | `ScheduleAnyway` | `DoNotSchedule` 在单个 user 节点时就会卡住：带污点的 system 节点也被算作没有 Proxy 的节点（默认 `nodeTaintsPolicy: Ignore`），第二个 Pod 无处可去；节点升级、排空时被封锁的节点同理 |
| `minDomains` | 不设 | 只对 `DoNotSchedule` 有效（与 `ScheduleAnyway` 同用会被 API 拒绝），作用是域不够时故意让 Pod Pending 来触发扩容，与“不卡住”的目标相反 |
| `maxSkew` | 1 | 2 个副本在 2 个可用区时 1 + 1；3 个副本时任意两个区最多差 1 |

**效果与边界**：

- 每次滚动更新（包括 `kubectl rollout restart`）后，只要另一个可用区 / 节点能放下 Pod，两个新 Pod 就分开。打散插件在调度器默认打分中的权重（2）高于资源均衡、镜像本地性（各 1），一般只有别处放不下、或节点间空闲资源差异很大时才会同区 / 同节点。
- 放不下时照常调度到同一个区或节点，不会卡住；单可用区、不用可用区（`GHCP_AVAILABILITY_ZONES=[]`）、只有一个 user 节点的集群只有一个域，行为与以前相同。
- 调度器不会移动已经运行的 Pod：节点 / 可用区故障后 Pod 集中到剩下的区，恢复后仍然集中，直到下一次滚动更新。需要立即重新分散时执行 `kubectl rollout restart deployment/ghcp-proxy -n <命名空间>`（逐个替换、不中断），不要手工删除 Pod。
- 核对：`kubectl get pods -n <命名空间> -l app.kubernetes.io/name=ghcp-proxy -o wide`，再用 `kubectl get nodes -L topology.kubernetes.io/zone` 对照节点所在可用区。

## 11. 成本驱动（量级，以 Azure 价格计算器为准）

| 项目 | 主要计费因素 | 降本选项 |
| --- | --- | --- |
| AKS 节点 | 2 × D2s_v5（system）+ 2–5 × D4s_v5（user）；AKS Standard 层控制面按集群小时计费 | 测试环境用更小的尺寸、减少节点、`Free` 层（需改模块） |
| MySQL 灵活服务器 | 计算（D2ads_v5）× 2（区域冗余高可用的备用服务器同价）、存储、备份超出部分 | 测试关闭 HA 或用 Burstable |
| Application Gateway WAF_v2 | 固定小时费 + 容量单位（公网模式才有） | 只在需要时开启；`GHCP_APPGW_MIN_CAPACITY` |
| NAT Gateway | 小时费 + 处理的数据量 | 与 LiteLLM 共用 |
| ACR Premium | 固定日费（为私有终结点） | 不需要私有终结点时可改 Standard（需改模块并开放公网） |
| Log Analytics | 采集量（容器日志、审计日志） | `GHCP_LOG_DAILY_QUOTA_GB`、关闭审计日志、缩短保留期 |
| 托管 Prometheus / Grafana | 采样量、Grafana 实例 | 默认关闭 |
| Key Vault、私有终结点、私有 DNS、磁盘 | 每个私有终结点按小时与流量；ZRS 盘比 LRS 略贵 | — |
| 诊断共享（可选） | SSD Provisioned v2 ZRS 按预置容量（最小 32 GiB，约 $5–6/月，基线 IOPS / 吞吐包含在内）+ 一个私有终结点（约 $7–8/月） | 不需要跨副本查看诊断时保持关闭 |

账号池本身的主要成本在 GitHub Copilot 席位（每个池账号占一个席位，包括空闲账号），不在 Azure。

## 12. 验证了什么、没有验证什么

**离线检查（不连接任何订阅或租户）**：

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Bicep 编译与 lint | `node --test deploy/azure/azure.test.mjs`（内部调用 Bicep CLI 0.44.1 的 `build`、`lint`、`build-params`） | 通过：编译无警告；按 `bicepconfig.json` 的严格规则（机密参数、输出不含机密等为 error）lint 无诊断；参数文件在默认值和公网开关样例下都能生成 |
| 模板结构 | 同上（检查编译后的 ARM JSON） | 通过：公网相关资源都带条件、默认关闭；MySQL 禁用公网、TLS、utf8mb4、触发器参数、私有终结点 `mysqlServer`；Key Vault RBAC + 默认拒绝；ACR Premium 无管理员账户；AKS Overlay + OIDC + Workload Identity + CSI 轮换；App GW WAF_v2、HTTP/2 关闭、响应缓冲关闭、TLS 策略、HTTPS 监听器、删除 `X-User-Identity`；WAF DRS 2.1 + Bot 1.1；没有 PostgreSQL / Redis；输出不含机密 |
| AKS overlay | `node --test deploy/kubernetes/azure-aks.test.mjs` | 通过：github.com、GHE.com、叠加全部组件三种渲染；镜像为 ACR + r4 digest；**每个 Pod 引用的每个 Secret 键都由它自己挂载的 SecretProviderClass 同步**；base 的安全上下文、副本、更新策略、探针与门禁不变；PVC 使用 Retain 的 Azure Disk 类；MySQL CA 恰为两个根证书且指纹匹配；内部负载均衡都是 internal |
| 渲染脚本 | `azure.test.mjs` | 通过：内网 github.com、公网 GHE.com（+ Proxy 内部负载均衡、DBA 方式、确认）、对外 Proxy（内部负载均衡只放行 App GW 子网）三种环境渲染后 `kubectl kustomize` 成功，除门禁脚本外无 `REPLACE_`；拒绝缺值确认、ConfigMap 中的机密、对全网开放的 Proxy 内部负载均衡 |
| 公网开关校验 | `azure.test.mjs` | 通过：主机名、CIDR、后端、重复主机名、未知键、类型；`proxy` 必须有 `proxyAllowedSourceCidrs`，宽于 /28 与缺少 mTLS 时警告，CA 证书格式校验；Proxy 的 WAF 策略总带来源与路径允许列表 |
| 多企业 | `azure-aks.test.mjs`、`azure.test.mjs` | 通过：default（github.com，环境变量）+ 一个 github.com + 一个 GHE.com 企业渲染成功；**registry 中每个机密文件都只由读取它的 Pod 的 SecretProviderClass 挂载**（SSO 12 个、Proxy 1 个、Login / Console 0 个），default 的原有名称不变；registry ConfigMap 与 `ENTERPRISE_REGISTRY_FILE` 接到 Proxy / SSO / Login；字段、机密字段、读取方、ID 规则与源码一致；24 种非法 registry（ID、`default`、缺少机密、`env` 引用、路径、GHE.com 规则、重复、`ssoLoginUrl` 等）被拒绝 |
| MySQL 账号初始化 | `azure.test.mjs` | 通过：语法；两种方式的授权；密码只作为绑定参数；输入校验 |
| PowerShell hooks | `azure.test.mjs`（有 pwsh 时） | 语法解析；每条 az 命令都经 `Invoke-Az`（追加 `--subscription`），kubectl 都显式带 kubeconfig |
| 仓库卫生 | `azure.test.mjs` | 没有订阅 / 租户 / 对象 ID（只有内置角色定义 ID 和全零示例）、公网 IP、真实主机名、本机路径、私钥或令牌 |
| 共享诊断（离线） | `azure.test.mjs`、`azure-aks.test.mjs` | 通过：开关默认关闭，存储账户、DNS 区域、私有终结点都带条件；FileStorage、关闭公网与共享密钥、NFS 必须传输加密、`NoRootSquash`、软删除，模板中没有任何账户密钥。渲染后静态 PV（NFS、`encryptInTransit`、RWX、Retain、名字带 namespace、默认 `hard` 挂载、没有 `nodeStageSecretRef`）与 PVC 绑定，Proxy 挂载点等于 `PROXY_ERROR_DIAGNOSTICS_DIR`，`PROXY_INSTANCE_ID` 来自 Pod 名，没有额外的 SecretProviderClass 和 NetworkPolicy 放行，其余四个 PVC 仍是 Azure Disk。诊断开关显式写出，与旧的 overrides 冲突、部署管理的键、缺少存储输出、容量 / `data` 卷过小都能识别。`data` 卷在 AKS 上为 `1Gi`，base 不变 |
| Proxy 分散（第 10.2 节） | `package.test.mjs`、`azure-aks.test.mjs`、`azure.test.mjs` | 通过：通用 overlay 只有节点约束；AKS overlay 与渲染脚本的输出同时有可用区、节点两条约束，都是 `ScheduleAnyway`、`maxSkew: 1`、`matchLabelKeys: [pod-template-hash]`；SSO、Login、Console 没有打散约束 |
| 既有检查 | `node --test deploy/kubernetes/package.test.mjs` | 通过（13 项；Proxy 一项加入了打散约束断言） |

**已在 Azure 上执行（2026-10，测试订阅，australiaeast）**：`azd up` 从零部署，四个服务为 r3 镜像。GitHub / GHE.com / Copilot 由集群内 mock 代替（default 与 3 个 GHE.com 企业），不连接真实 GitHub、不调用模型；Login 是真实的 Chromium 登录（经 mock 的 GHE.com 页面与本部署的 SSO SAML）。

| 检查 | 结果 |
| --- | --- |
| 部署 | `azd provision` + postprovision 完成：VNet 与 4 个子网（共一个 /24）、NAT Gateway、AKS（CNI Overlay + Cilium）、MySQL 灵活服务器（私有终结点）、ACR（按 digest 导入 r3）、私有 Key Vault、Log Analytics。部署中发现 7 个模板问题，均已修复（见下表） |
| 机密 | Key Vault CSI + Workload Identity 同步四个服务的机密；每个企业的 6 个 SSO 机密只挂到 SSO 的 `/run/secrets/<id>`，Proxy / Login / Console 没有 |
| MySQL | 私有终结点 + TLS 1.3 + utf8mb4；账号初始化 Job（方式 A）；`enterprise-v1/*` 迁移；8.0 → 8.4 原地升级期间应用自动恢复、租约保留（升级后 12 项检查通过） |
| 多企业 | default + 两个企业：就绪、激活（cap 4）、跨企业开户。运行时按第 8.6 节新增第 4 个企业（写 Key Vault → registry → postprovision → Proxy / SSO / Login 滚动重启 → `draft` → 激活），43 秒内有 2 个 ready 账号 |
| 推理 | 三个 API × JSON / SSE；同一调用方在两个 Proxy 副本上落到同一成员；错误 key 返回 401 |
| 滚动更新 | 持续负载下滚动替换两个 Proxy：长连接 1389/1389、新连接 1364/1364，零失败 |
| 配置变化 | 改 azd 值后只有读取该值的服务滚动更新（`ghcp.azure/config-hash`，第 6 节） |
| 公网开关 | App GW WAF_v2（公网 + 私网前端），Key Vault 中的通配符证书（TLS 1.3，两个前端都通过系统信任链校验），split-horizon DNS（每个对外主机名一个私有区域）。Console 经 App GW 打开与登录，跨站写入 403。Proxy 只放行推理路径：`/healthz`、`/api/*`、`/internal/*` 在 WAF 层 403；推理 JSON / SSE 正常 |
| 迁移恢复（第 8.7 节） | 用本地演练留下的合成备份（`bf38374` 单企业版、MySQL + 双 Proxy，SSO / Login 的数据在 `-wal` 中）：azd 企业身份与机密改为备份的值，`Restore-GhcpData.ps1 -ReplaceExistingData` 导入（TLS 1.3，11 张表、触发器、7 个账号、3 个租约；文件属主 1000、权限只限属主），批准后启动 r4。核对 17/17：四个服务 `releaseLine: multi`；`schema_migrations` 3 条 + `enterprise-v1/*` 8 条；只有 `default` 且为 `active`；3 个调用方仍在原账号上；下一个账号名序号 7（接在已有账号之后，不会与 GitHub 上已有的用户重名）；7 个 SSO 用户；Console 用原管理员登录；预热保持暂停；没有指纹或表结构错误 |
| 端到端迁移演练（迁移指南第 7–8 节） | 原环境为同一 AKS 中单独命名空间里的单企业版 r4（MySQL 8.4 + 双 Proxy，SSO / Login / Console 用数据卷，GHE.com 形态的 mock 企业）。按迁移指南第 7 节逐步执行：暂停、停机、`mysqldump`、7.2 节的 Kubernetes 临时 Pod 备份命令（r4 正常停止后没有 `-wal` 文件）、`Restore-GhcpData.ps1 -ReplaceExistingData`、启动多企业版 r4。切换后 8 项通过：多企业版、`default` 为 `active`、账号与原环境相同、3 个已有调用方经两个 Proxy 仍落在原账号、新调用方分到空闲账号。取消暂停后补号需要先调高 `default` 的 cap（沿用原环境的 6），之后新开 3 个账号，名字接着原序号，经新 SSO 完成 SAML 与授权。回退 6 项通过。测试订阅的夜间自动化重启了 mock（GitHub 侧状态丢失）并降级了未挂载的数据盘：mock 按备份重新灌入用户、席位与 token 后重做恢复；原环境的 SSO / Login / Console 数据用同一份备份（SHA-256 相同）装入新建的卷后回退 |
| 关闭 Proxy 对外 | `proxy: false` 后 `azd provision`：只剩 Console 的监听器，Proxy 主机名在 App GW 上 404，Console 不受影响；Proxy 内部负载均衡与 NetworkPolicy 被删除 |
| 来源限制 | 允许列表之外的来源（AKS 的 NAT 出口、互联网扫描）对两个对外主机名均为 403；未配置的主机名 404 |
| 长请求（经 App GW，`POOL_INFERENCE_TIMEOUT_SECONDS=600`） | SSE 300 秒与 550 秒：200，最大分块间隔 0.25 秒（响应不缓冲）。非流式 300 秒无输出：200（修复内部负载均衡空闲超时之后，见下表）。**r3 下非流式 550 秒无输出：Proxy 在 300 秒返回 502**——Proxy 用 Node 内置 fetch 调上游，其默认响应头超时为 300 秒，与 App GW 无关；r4 已修复，见下一行 |
| r4（`multi-ea1a29e-amd64-r4`）复测 | 按 digest 导入 ACR，postprovision 重新渲染，四个服务滚动升级到 r4。550 秒无输出的非流式请求（在 Proxy Pod 内经回环地址发出，上游为 northwind mock）：200，550.2 秒；同时的 SSE 550 秒：200，2203 个分块，最大间隔 0.25 秒；Proxy 日志没有上游失败。此时 Proxy 已不再对外，App GW 路径的 550 秒请求没有重测（300 秒的已在修复内部负载均衡空闲超时后通过） |
| 共享诊断（2026-12-01，NFS） | 另一套从零部署的测试环境，`GHCP_PROXY_SHARED_DIAGNOSTICS=true` 后 `azd provision`：新建 SSD 存储账户（`PremiumV2_ZRS`，公网与共享密钥关闭，NFS 必须传输加密）、32 GiB NFS 共享（基线 3,032 IOPS / 129 MiB/s）、私有终结点与 `privatelink.file` 区域，其余资源不变。两个 Proxy 在可用区 1、2 的不同节点上，经 AzNFS TLS 隧道一次挂载成功，滚动更新约 1 分钟、无中断；共享根目录 `root:1000 2770`，文件 `1000:1000`。上游错误由 mock 产生（不连真实 GitHub）。每个 Pod 写自己的 `instances/<Pod 名>/`，**任一 Pod 都列出并能打开两个 Pod 的全部诊断**；经 Console 列表 12 次结果一致，6 条诊断各打开 6 次均为 200。**经 Console 的 Clear 对两个 Pod 同时生效**（两次，第二次在 NFS 上 rename 覆盖截止时间文件），之后新产生的诊断正常可见。滚动重启换 Pod 后诊断保留；旧 Pod 目录清理命令只删除旧目录。关闭开关后 Proxy 平滑回到 emptyDir、删除 PVC / PV；重新打开后原有诊断仍在。故障注入（节点上丢弃发往私有终结点的包）：上游出错的请求在共享不可达期间挂住、恢复后自动完成；成功的请求不受影响；`soft` 无效（见第 10.1 节表格） |

**部署中发现并已修复的问题**：

| 问题 | 现象 | 修复 |
| --- | --- | --- |
| 设置 API server 允许列表时没有包含 NAT 出口 IP | 节点连不上 API server，AKS 创建失败（`K8SAPIServerConnFail`） | 自动加入本模板 NAT 的出口 IP（第 3.3 节） |
| postprovision 渲染成功却判为失败 | PowerShell 把渲染脚本的输出并入函数返回值 | `Invoke-Renderer` 输出改走 `Out-Host` |
| MySQL 默认 8.0 | 8.0 标准支持 2027-01-31 结束，之后自动按 vCore 计 Extended Support 费用 | 默认 8.4（第 3.4 节） |
| 订阅注册了 App GW 网络隔离（`EnableApplicationGatewayNetworkIsolation`） | App GW 创建失败，要求子网委派 | App GW 子网委派给 `Microsoft.Network/applicationGateways`（第 9 节） |
| 应用部署后再运行 postprovision | MySQL 账号初始化 Job 被命名空间的默认拒绝策略阻断，超时失败（新增企业、打开公网开关都要重跑） | 为该 Job 渲染只放行 MySQL 3306 的 NetworkPolicy |
| 改 azd 值后 ConfigMap 更新但 Pod 不重启 | 打开 Console 公网访问后 `CONSOLE_PUBLIC_BASE_URL` 不生效 | Pod 模板注解 `ghcp.azure/config-hash`（第 6 节） |
| 单独运行 hook 脚本时读不到 Bicep 输出的整数 | `GHCP_PROXY_REPLICAS=2` 在 azd 环境中没有引号，`Import-AzdEnvironment` 只认带引号的值，渲染报缺值（`azd hooks run` 不受影响，直接运行 `deploy-app.ps1` 会失败） | 同时接受带引号与不带引号的值 |
| Proxy 内部负载均衡的 TCP 空闲超时为 Azure 默认 4 分钟 | 经 App GW 的 300 秒非流式请求在 268 秒被重置，App GW 返回 502 | 注解 `azure-load-balancer-tcp-idle-timeout: "15"`；LiteLLM 的内部负载均衡需要同样设置（第 7 节） |
| 诊断共享最初用 SMB + 账户密钥 | 订阅的 Azure Policy（`StorageAccount_DisableLocalAuth_Modify`）在创建时把存储账户的 `allowSharedKeyAccess` 改为 `false`，SMB 挂载 `mount error(13): Permission denied`（网络、密钥、SMB 协议设置都已排除） | 改用 NFS 4.1（不用密钥）；模板显式关闭共享密钥（第 10.1 节） |
| 共享诊断不可达时请求挂住 | 故障注入：Proxy 在请求路径上等待诊断写入，共享不可达时上游出错的请求挂住；`soft` 在 TLS 隧道下无效，不加密时约 300 秒才放弃 | 部署层面无解，保留传输加密和默认 `hard`，写入文档；根本解法需要改 Proxy（写入不阻塞响应） |

**测试订阅的成本自动化**：每天约 16:00 UTC，一个外部主体停止 AKS、MySQL 与 App GW，并把未挂载的数据盘从 `Premium_ZRS` 改为 `Standard_LRS`；改后的盘不属于任何可用区，再也挂不到可用区中的节点（Pod 停在 `FailedAttachVolume`），只能删除后重建。客户订阅有类似策略时，应把本部署的资源组与 AKS 节点资源组排除在外。

**观察到的其他情况**：运维机经 Global Secure Access 等代理访问时，App GW 与 API server 看到的来源是代理的出口地址，不是本机查询到的公网 IP，允许列表要按实际来源配置（WAF 日志 `ApplicationGatewayFirewallLog` 中可以看到被拒的来源）。App GW 公网 IP 开放后很快会有互联网扫描（日志中为 404 或 403）。Login 的 NetworkPolicy 保留了 base 中 `REPLACE_INGRESS_NAMESPACE` 的占位规则（不匹配任何 namespace，无副作用）。

**没有验证**：

- 公网前端上允许列表**之内**的来源：测试机的流量经代理出口，不在允许列表中；允许路径改从 VNet 内经 App GW 私网前端验证（同一组监听器、WAF 策略与后端设置）。因此公网 IP 的 15 分钟空闲超时没有用超过 4 分钟的请求实测。
- 私有集群、复用 VNet / AKS、Proxy 的 mutual TLS、SSO 或 LiteLLM 端点对外、MySQL 高可用切换、DBA 方式（方式 B）、`azd down`。
- WAF 托管规则对 SSO 的误报（Console 的页面、登录与推理请求在 `Prevention` 模式下没有误报）；建议首次对外时以 `Detection` 观察。
- 真实 GitHub 企业（SAML、SCIM、席位、Copilot），按新部署指南在客户环境验证。
- 第 10.2 节的可用区约束与 `matchLabelKeys` 只做了离线渲染检查，还没有在集群中复测滚动更新后的分布；首次部署后按该节的核对命令确认。

## 13. 已知限制与待确认

- **r3 及更早版本的非流式推理实际最长约 300 秒**（产品行为，与部署方式无关）：Proxy 调上游使用 Node 内置 fetch，默认响应头超时 300 秒，上游超过 300 秒才返回响应头时请求以 502 失败，`POOL_INFERENCE_TIMEOUT_SECONDS` 设到 600 也不能延长。**r4 已修复**（本目录部署 r4；第 12 节复测）。
- MySQL 管理员密码保存在运维机器的 azd 环境中（第 5.1 节），建议初始化后轮换。
- 公网开关关闭后不会自动删除 App GW（第 7 节）。
- `SSO_PUBLIC_BASE_URL` 改变需要同步 GitHub SAML 设置（public-access-design.md 第 8 节）。
- 复用 VNet / AKS 时模板在别的资源组创建资源，不能 `azd down`。
- Proxy 的 `verify-ca` 不校验 MySQL 主机名（产品行为）。
- 共享诊断：共享不可达时，上游出错的 Proxy 请求会挂住直到共享恢复（实测，第 10.1 节；根本解法在 Proxy 代码）；Proxy Pod 启动依赖共享可用；Clear 不删除其他 Pod 的文件，旧 Pod 的子目录需要手工清理。
- 需要客户确认：订阅与地域、网段规划（尤其与 LiteLLM / 本地网络的重叠）、是否私有集群、MySQL SKU 与高可用、对外主机名与证书、管理员与开发者出口网段、GitHub 侧是否启用 IP 允许列表、日志保留与预算。
