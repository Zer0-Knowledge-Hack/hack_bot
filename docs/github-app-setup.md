# GitHub App Setup (Read-Only Pending Items)

`hack_bot` uses an Organization GitHub App (read-only) to list each member's
open assigned issues and pending pull request review requests across
repositories already linked via `/linkrepo`.

If the GitHub App secrets are not configured, `/pending` and the daily DM digest
degrade gracefully and continue serving ClickUp tasks without failing.

## 1. Create the GitHub App

In your GitHub organization (**Settings → Developer settings → GitHub Apps → New GitHub App**):

- **GitHub App name**: e.g. `hack-bot-readonly` (must be globally unique)
- **Homepage URL**: your bot's repository or public URL
- **Webhook**: **Uncheck** *Active* (webhook alerts use the separate org webhook secret)
- **Where can this GitHub App be installed?**: *Only on this account*

### Repository Permissions (Exact Minimum)

Grant the following repository permissions (leave everything else **No access**):

| Permission | Access | Used By |
|---|---|---|
| **Issues** (`issues`) | Read-only | Phase 1 (`/pending`, daily digest) |
| **Pull requests** (`pull_requests`) | **Read and write** | Phase 1 & 3 reading + Phase 3 user-signed `POST /pulls/{number}/reviews` |
| **Checks** (`checks`) | Read-only | Phase 3 (PR check-runs CI pre-filter) |
| **Commit statuses** (`statuses`) | Read-only | Phase 3 (PR legacy commit status CI pre-filter) |

- **Metadata** (`metadata: read`) is added automatically by GitHub.
- Even though the App enables **Pull requests: Read and write** for user-to-server review submission, the bot's own installation token request explicitly downgrades `permissions` to read-only (`issues`, `pull_requests`, `checks`, `statuses`).
- Leave **Expire user authorization tokens** enabled (default on GitHub Apps); `hack_bot` stores the encrypted refresh token and renews access tokens automatically via a D1 lease.

## 2. Generate a Private Key

1. After creating the app, scroll to **Private keys** and click **Generate a private key**.
2. Save the downloaded `.pem` file securely (never commit it to git).
3. Note the **App ID** shown at the top of the app's **General** settings page.

## 3. Install the App on Your Organization

1. Open **Install App** in the left sidebar and install it on your organization.
2. Select either **All repositories** or **Only select repositories** (at minimum the repositories linked with `/linkrepo`).
3. After installing, copy the **Installation ID** from the browser URL:
   `https://github.com/organizations/<org>/settings/installations/<INSTALLATION_ID>`

## 4. Configure Wrangler Secrets

Set the three required secrets on the Worker:

```bash
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_INSTALLATION_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
```

For `GITHUB_APP_PRIVATE_KEY`, paste the full PEM contents (both PKCS#1
`-----BEGIN RSA PRIVATE KEY-----` and PKCS#8 `-----BEGIN PRIVATE KEY-----`
formats are supported).

For local development (`.dev.vars`), put the PEM on one line using `\n` escapes:

```dotenv
GITHUB_APP_ID=123456
GITHUB_APP_INSTALLATION_ID=789012
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
```

## 5. Map Member GitHub Usernames & Enable Daily Digest

1. Each member links their GitHub login in the team's data channel or DM:
   `/profile set github_username <github-login>`
2. An admin configures the team's fixed daily UTC digest schedule:
   `/digest schedule 09:00`
3. Members can check pending items anytime with `/pending` and opt out/in of
   the daily DM digest with `/digest off` or `/digest on`.
