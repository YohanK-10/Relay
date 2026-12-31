# Putting Relay online

These files run Relay's public demo on one 2 GB AWS server, release it from GitHub, and send an email when something breaks. **Nothing here has run on a real AWS account yet.**

The public version is `compose.public.yaml`: one application server, the merge worker, PostgreSQL, Redis, and Caddy with HTTPS. The laptop version in `compose.yaml` has a second application server and dashboards. Online there is only one, so the site is down for a moment during a release, and open demos end.

## What it creates

- A server with only ports 80 and 443 open. There is no SSH port.
- Sign-in for GitHub without a stored AWS key. It works only for `main` of this repository, and only to release a commit.
- A database copy every night, kept 30 days in S3.
- Emails when the site is down, or when memory, swap or disk is nearly full.

A release goes: push to `main`, tests pass, GitHub builds two images, and the server runs `deploy/release.sh`. If the new version is not healthy within five minutes, the previous one is started again. Database changes are not undone, so a copy is saved first.

`modules/` is a copy of the modules in [AtlasWatch](https://github.com/YohanK-10/AtlasWatch), so that each repository works by itself. Change both.

## Setup

Set up AtlasWatch first if both use the same AWS account. It creates GitHub's sign-in, which an account can have only once, and the cost warnings. Without AtlasWatch, set `create_github_sign_in = true`.

1. In `infra`, copy `terraform.tfvars.example` to `terraform.tfvars` and fill it in.
2. Copy `deploy/env.example` to `deploy/.env`, fill it in, and store it in AWS from the repository root:

   ```
   aws ssm put-parameter --region eu-central-1 --name /relay/env --type SecureString --value file://deploy/.env
   ```

3. Run `terraform init` and `terraform apply` in `infra`.
4. Point the domain's A record at `public_ip`, and confirm the email from AWS about alerts.
5. In GitHub, create an environment called `production` that only `main` can use. Add the five values from `github_variables` as repository variables. Until `AWS_DEPLOY_ROLE_ARN` exists, GitHub skips the release.
6. Run the verification workflow on `main` again. The first release fails because the new images are private. Make `relay-api` and `relay-worker` public on GitHub, then run the failed job again.
7. Open the site in two windows, choose **Try the demo**, and check that both show "2 online".

Keep `terraform.tfstate`. It is Terraform's record of what it created, and Git ignores it.

To look inside, open a shell with `aws ssm start-session --target <instance id>`, then use `sudo deploy/compose.sh ps` or `sudo deploy/compose.sh logs --tail 100 a` in `/opt/relay`.

## Moving to another host

`deploy/bootstrap.sh` and `deploy/release.sh` work on any Ubuntu 24.04 server. Clone the repository there, copy `deploy/.env`, run both, and load the newest backup as `deploy/backup.sh` explains. AWS suspends a free account after six months or when its credits run out, so move before that.

## Cost

About $24 a month in Frankfurt: server $17.50, public address $3.65, disk $2.86. These are list prices from 31 December 2026, before tax.

## How it was checked

On a laptop, with the containers limited to 1.5 GB of memory and two CPU cores, about what a 2 GB server leaves for them:

- **Live editing over HTTPS.** Without `SERVER_FORWARD_HEADERS_STRATEGY`, live connections were refused and the login cookie was not marked secure. With it, all eight demo checks in `web/guest-test.mjs` pass in Chrome.
- **Usage limits.** One address got ten demos and was then refused, also when it claimed other addresses. A second address still got its own ten.
- **Load.** 30 visitors with two windows each, 40 edits a second: 437 MB needed at most, no errors, every edit stored once. Half of the saves took under 0.3 seconds and the slowest 1.3. The CPU was full, so this is about the limit.
- **Terraform.** `terraform validate`, and tests that use made-up AWS answers.
- **Releases.** `deploy/release.test.sh`, and a real local release followed by a broken one that went back by itself. Downloading published images was skipped, because none exist yet.

Not checked: a real AWS account, the GitHub release job, and a real AWS processor, which will be slower.
