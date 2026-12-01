// Proxy 错误诊断的共享存储（可选，GHCP_PROXY_SHARED_DIAGNOSTICS=true 时部署）：Azure Files NFS 4.1 共享，
// 所有 Proxy 副本挂载同一个目录（PROXY_ERROR_DIAGNOSTICS_SHARED=true，每个 Pod 写自己的子目录、读取时合并），
// Console 无论落到哪个副本都能看到全部副本的诊断。选型理由见 ../../README.md 第 10.1 节。
//
// - SSD（FileStorage），Provisioned v2：NFS 只在 SSD 上提供；v2 的最小共享为 32 GiB，基线 IOPS / 吞吐包含在内。
// - ZRS：共享不绑定可用区，任意可用区的节点都能挂载。
// - 只走私有终结点：publicNetworkAccess Disabled，节点经 privatelink.file.* 解析到私有 IP（TCP 2049）。
// - NFS 不用账户密钥：allowSharedKeyAccess=false（与常见的“禁用本地认证”策略一致），访问控制靠私有网络。
// - 传输加密：NFS 必须经 TLS（AzNFS / stunnel，Azure Files CSI 驱动的 encryptInTransit）；HTTPS-only 保持开启。

param location string
param name string
param shareName string

@description('PremiumV2_ZRS 或 PremiumV2_LRS（main.bicep 的 diagnosticsStorageSkuName 已限定取值）。')
param skuName string

@minValue(32)
@maxValue(1024)
param shareQuotaGiB int

param privateEndpointSubnetId string
param privateDnsZoneId string
param tags object = {}

resource storage 'Microsoft.Storage/storageAccounts@2025-06-01' = {
  name: name
  location: location
  tags: tags
  kind: 'FileStorage'
  sku: {
    name: skuName
  }
  properties: {
    publicNetworkAccess: 'Disabled'
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'None'
    }
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    allowCrossTenantReplication: false
    defaultToOAuthAuthentication: true
  }
}

resource fileService 'Microsoft.Storage/storageAccounts/fileServices@2025-06-01' = {
  parent: storage
  name: 'default'
  properties: {
    // 误删共享后 7 天内可以恢复。
    shareDeleteRetentionPolicy: {
      enabled: true
      days: 7
    }
    protocolSettings: {
      nfs: {
        encryptionInTransit: {
          required: true
        }
      }
    }
  }
}

resource share 'Microsoft.Storage/storageAccounts/fileServices/shares@2025-06-01' = {
  parent: fileService
  name: shareName
  properties: {
    enabledProtocols: 'NFS'
    // CSI 驱动挂载后以 root 设置挂载点的属组（Pod 的 fsGroup）与权限；RootSquash 会让这一步失败。
    // 只有 Proxy Pod 挂载这个共享，Proxy 以非 root（1000:1000）运行。
    rootSquash: 'NoRootSquash'
    shareQuota: shareQuotaGiB
  }
}

module privateEndpoint 'private-endpoint.bicep' = {
  name: 'ghcp-pe-diagnostics-file'
  params: {
    location: location
    name: 'pe-${name}-file'
    subnetId: privateEndpointSubnetId
    targetResourceId: storage.id
    groupId: 'file'
    privateDnsZoneId: privateDnsZoneId
    tags: tags
  }
}

output id string = storage.id
output name string = storage.name
output shareName string = share.name
output shareQuotaGiB int = share.properties.shareQuota
