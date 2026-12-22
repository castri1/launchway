@AGENTS.md

## Notes for Claude Code

- The AWS plugin `aws-core@claude-plugins-official` is enabled in `.claude/settings.json`. Use
  its skills (for example `aws-cdk`, `aws-serverless`, `aws-iam`, `aws-well-architected-review`)
  for details on how an AWS service works. Where its advice differs from this repository's
  decisions, the repository wins (see "How we build here" above).
- If the plugin's documentation tools fail or are unavailable, read the AWS documentation
  website (docs.aws.amazon.com) directly.
- The plugin's MCP server can call AWS with local credentials. Use only read-only calls, only
  when the task needs them, and never against prod. Never use it to create, change or delete
  resources: deploying stays with the pipelines.
- `.claude/settings.json` denies reading secret files and running deploy commands. Do not try
  to work around these rules; if a task seems to need it, stop and ask.
