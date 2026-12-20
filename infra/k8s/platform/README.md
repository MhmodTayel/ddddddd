# Platform manifests (applied by the platform team)

Example manifests for the dependencies the FlowGate Helm chart expects. They are **examples**, not a
supported installer: names, sizes, storage classes, node labels and failure-domain labels (D16) must be
adapted to the Huawei DC cluster. None of them contains a secret.

| File                        | What                                                                                                                         | Chart expectation (`values.yaml` → `networkPolicy`)       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `00-namespaces.yaml`        | namespaces and the data-plane node-pool convention                                                                           | `valkey`, `postgres`, `minio`                             |
| `10-valkey-values.yaml`     | Valkey primary + replica + 3 Sentinels (Helm values for a Bitnami-style `valkey` chart; operator alternatives listed inside) | pods labelled `app.kubernetes.io/name: valkey`, port 6379 |
| `20-cnpg-cluster.yaml`      | CloudNativePG `Cluster`: primary + synchronous standby, WAL archive to MinIO                                                 | pods labelled `cnpg.io/cluster: flowgate-pg`, port 5432   |
| `30-minio-tenant.yaml`      | MinIO Operator `Tenant` and the `flowgate-assets` bucket                                                                     | pods labelled `v1.min.io/tenant: flowgate`, port 9000     |
| `40-secretstore-vault.yaml` | external-secrets `ClusterSecretStore` for Vault (Kubernetes auth)                                                            | `externalSecrets.secretStoreRef.name: vault-flowgate`     |

Apply order: namespaces → Vault/external-secrets (platform-owned) → 40 → Valkey, CNPG, MinIO → the FlowGate chart.

Validate (no cluster needed): `kubeconform -strict -schema-location default -schema-location
'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' 20-cnpg-cluster.yaml 30-minio-tenant.yaml 40-secretstore-vault.yaml`.
