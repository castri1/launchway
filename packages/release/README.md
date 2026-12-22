# @launchway/release

Part of Launchway, which deploys TypeScript and Python projects to AWS: the release commands of a Launchway repository.

```bash
launchway-release status [<sha>]                 # how far a commit has got (read-only)
launchway-release approve [<sha>]                # for a person: answer pending approvals
launchway-release compute [--days <n>]           # each pipeline step's compute and cost (read-only)
launchway-release affected --base <sha>          # the deploy units a change starts (no AWS calls)
launchway-release ci plan|start …                # the steps of the deploy workflow
```

`launchway-release --help` lists the options. Run it in the repository.
