// Proxy 错误诊断的共享存储（可选，GHCP_PROXY_SHARED_DIAGNOSTICS=true 时部署）：Azure Files SMB 共享，
// 所有 Proxy 副本挂载同一个目录（PROXY_ERROR_DIAGNOSTICS_SHARED=true，每个 Pod 写自己的子目录、读取时合并），
// Console 无论落到哪个副本都能看到全部副本的诊断。选型理由见 ../../README.md 第 10.1 节。
//
// - 只走私有终结点：publicNetworkAccess Disabled，节点经 privatelink.file.* 解析到私有 IP（TCP 445）。
// - Standard（HDD，transaction optimized）按实际用量计费，没有最低预置容量；ZRS 可以挂到任意可用区的节点。
// - 挂载用存储账户密钥（SMB 托管标识 / 工作负载标识挂载在 AKS 上仍是预览，见 README）：密钥经 ARM 写入
//   Key Vault，集群内由 Secrets Store CSI 同步成 Secret 给 Azure Files CSI 驱动，不出现在清单或 azd 环境里。

param location string
param name string
param shareName string

@description('Standard_ZRS 或 Standard_LRS（main.bicep 的 diagnosticsStorageSkuName 已限定取值）。')
param skuName string

@minValue(1)
@maxValue(1024)
param shareQuotaGiB int

param privateEndpointSubnetId string
param privateDnsZoneId string
param keyVaultName string
param tags object = {}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: name
  location: location
  tags: tags
  kind: 'StorageV2'
  sku: {
    name: skuName
  }
  properties: {
    accessTier: 'Hot'
    publicNetworkAccess: 'Disabled'
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'None'
    }
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    // SMB 用账户密钥挂载（NTLMv2）。关闭它会让 CSI 驱动无法挂载。
    allowSharedKeyAccess: true
    allowCrossTenantReplication: false
    defaultToOAuthAuthentication: false
  }
}

resource fileService 'Microsoft.Storage/storageAccounts/fileServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    // 误删共享后 7 天内可以恢复。
    shareDeleteRetentionPolicy: {
      enabled: true
      days: 7
    }
    protocolSettings: {
      smb: {
        // Linux 内核 cifs 客户端默认协商 SMB 3.1.1；只允许 3.1.1 + AES-GCM 加密。
        versions: 'SMB3.1.1'
        channelEncryption: 'AES-128-GCM;AES-256-GCM'
        authenticationMethods: 'NTLMv2;Kerberos'
        kerberosTicketEncryption: 'AES-256'
      }
    }
  }
}

resource share 'Microsoft.Storage/storageAccounts/fileServices/shares@2023-05-01' = {
  parent: fileService
  name: shareName
  properties: {
    enabledProtocols: 'SMB'
    accessTier: 'TransactionOptimized'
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

// 账户名和密钥都写进 Key Vault：Azure Files CSI 驱动要求 Secret 同时包含 azurestorageaccountname 与
// azurestorageaccountkey，而 Secrets Store CSI 同步出的 Secret 只能取自 Key Vault 对象。
// 每次 azd provision 都用当前的 key1 覆盖（轮换 key1 后重新 provision 即可）。
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource accountNameSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'ghcp-diagnostics-storage-account'
  properties: {
    value: storage.name
  }
}

resource accountKeySecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'ghcp-diagnostics-storage-key'
  properties: {
    value: storage.listKeys().keys[0].value
  }
}

output id string = storage.id
output name string = storage.name
output shareName string = share.name
output shareQuotaGiB int = share.properties.shareQuota
