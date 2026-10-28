# lore data plane over 443 gRPC

`vcs.tokenaissance.com:41337` is Cloudflare-proxied and **not routed**. The
in-cluster service works; the public path needs a dedicated 443 gRPC host.

## Target topology

```text
lore CLI ──grpcs://vcs-grpc.tokenaissance.com:443──▶ Cloudflare (gRPC on,
                                                       SSL Full strict)
          ──▶ ingress-nginx (backend-protocol: GRPC)
          ──▶ lore:41337 (gRPC)
```

QUIC/raw 41337 is separate: use Cloudflare Spectrum (TCP+UDP) or a DNS-only
subdomain. Ordinary Cloudflare proxying does not forward 41337.

## Apply

1. Create the DNS name (proxied) and a certificate for it.
2. Enable **Network → gRPC** in Cloudflare.
3. Apply the example ingress, replacing the TLS issuer/secret if needed:

   ```bash
   kubectl apply -f deploy/lore-grpc-ingress.example.yaml
   ```

4. Add the host to the Worker:

   ```bash
   printf 'lore,vcs.tokenaissance.com,vcs-grpc.tokenaissance.com' \
     | npx wrangler secret put VCS_JWT_ROOT_DOMAINS --name tokenaissance-pi-durable-dev
   ```

5. Point the client at `grpcs://vcs-grpc.tokenaissance.com:443` and run
   `repository list` / `clone`.

## Verify

```bash
grpcurl -vv vcs-grpc.tokenaissance.com:443 list
# or with the lore CLI:
lore --identity-token "$JWT" repository list grpcs://vcs-grpc.tokenaissance.com:443
```

A gRPC error from the VCS is success at the transport layer; a Cloudflare 403 or
TLS failure is not.

## Not covered

- Spectrum / DNS-only 41337 for QUIC.
- Origin firewall/mTLS when bypassing Cloudflare.
- Automatic DNS/certificate creation; those are operator steps.
