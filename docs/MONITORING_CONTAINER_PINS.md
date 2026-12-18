# Compose monitoring image versions

The Compose monitoring services use pinned multi-platform image digests:
[Prometheus 3.13.7 LTS](https://prometheus.io/download/) and
[Grafana OSS 13.4.0](https://grafana.com/grafana/download?edition=oss&platform=docker).
The backend image uses `/health/ready` when launched directly, matching the
Compose health check. The public liveness route remains unchanged.

When refreshing a pin, verify the release notes and registry manifest for the
required architecture. Compare versions against any running or previously
used image before reusing an existing data volume. Do not open newer persisted
data with an older service without confirming downgrade support. Validate the
Compose config and exercise the scrape and Grafana startup against disposable
data before a rollout. These pins don't alter the separate hosted service.
