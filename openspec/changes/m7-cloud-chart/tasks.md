## 1. Chart

- [x] 1.1 `values.yaml`: the `ingress` block (off by default): `className`, `annotations`, `hosts[].host` and `paths`, `tls[]` naming existing Secrets
- [x] 1.2 `templates/ingress.yaml`: the `networking.k8s.io/v1` Ingress `<fullname>`, routing to Service `<fullname>` port `api`; refusals for auth off, no hosts, an empty host, no TLS, an incomplete TLS entry and an uncovered host
- [x] 1.3 `NOTES.txt`: the Ingress URL, and a warning when the daemon's ingress policy has no controller peer
- [x] 1.4 `examples/cloud.yaml`: registry and tag, pull Secret, storage class, CloudNativePG with the managed-Postgres alternative, TLS Ingress, the controller peer, M6 credential split

## 2. Tests

- [x] 2.1 `test/deploy/cloud/cloud-chart.test.ts`: defaults render no Ingress, the cloud render, Ingress fields and Service reference, every refusal, both Postgres modes, credential isolation, release and fullname behaviour, the daemon's config checks on the cloud config
- [x] 2.2 `test/host/chart.test.ts`: the example list gains `cloud.yaml`; the exact nine-resource check stays on `minimal.yaml` and `github.yaml`

## 3. Documentation

- [x] 3.1 `docs/cloud-deployment.md`: offline validation, operator-supplied inputs, the Ingress access path, the live M3/M5/M6 checklist
- [x] 3.2 `docs/kubernetes.md`: the Ingress row and a link to the cloud guide

## 4. Verification

- [x] 4.1 `openspec validate m7-cloud-chart --strict`
- [x] 4.2 Composition with the pending M6 changes in a temporary copy
- [x] 4.3 The configured check, once, recorded in `evidence.md`
