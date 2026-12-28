# Deploy retrigger v2.5.2

Main-branch regressions failed on merge commit 738d881 whose tree is identical to PR #108 head 38d0ef0 (all PR checks green), so deploy-production never ran. This non-shipped note retriggers the main workflow without changing shipped assets or the version.
