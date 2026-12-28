# CI host decisions

- Keep fork jobs on GitHub-hosted runners. Outside code must not run on the owner's computer. In `release-package.yml`, the optional `scout` build job always runs on GitHub-hosted `ubuntu-24.04`, while `publish` runs on the self-hosted runner.
- Use `gha-runner` without sudo and use rootless Podman. A build container must have no more host rights than that account.
- Use separate runner work directories so concurrent jobs cannot overwrite checkout state.
- Limit compiler parallelism across slots to avoid CPU contention.
- Keep compiler caches outside job temporary directories. Do not change shared cache ownership while another job can use it.
- Keep package caches separate because package containers build as root.
- Use prepared images for PR speed, and skip redundant PR runs via `.github/scripts/ci-reuse.py` when non-doc inputs match an earlier passing run. Nightly and full manual runs test dependency installation from a clean container.
- Keep nightly dispatch state outside checkouts (`~/.local/state/triangulator/nightly-dispatch.json`). Workflows have no GitHub `on: schedule:` triggers; `.github/scripts/dispatch-nightly.py` submits `sanitizers.yml`, `almalinux-user-test.yml`, and `release-package.yml` via `workflow_dispatch` once per IST day after 03:00 so a checkout change does not repeat work.
- The T3 host must be awake at dispatch time, with authenticated `gh` and available runner services. A missed schedule needs a later dispatch that day.
- Rootless containers can leave files owned by subordinate IDs after interruption. Remove affected job-owned output through `podman unshare` as `gha-runner` before the next checkout.
- Setup and operation: [runner setup](../.github/scripts/self-hosted-runner-setup.sh), [nightly dispatcher](../.github/scripts/dispatch-nightly.py), [workflows](../.github/workflows/).
