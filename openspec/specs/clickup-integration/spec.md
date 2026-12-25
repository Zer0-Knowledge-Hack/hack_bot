# ClickUp Integration Specification

## Purpose

Lets team members act on ClickUp from Telegram, each with their own ClickUp account, through a `TaskTracker` port.

## Requirements

### Requirement: Isolated per-user tracker access

The domain MUST reach ClickUp only through the `TaskTracker` port. The bot MUST be a public OAuth client of the ClickUp MCP server (dynamic client registration, PKCE S256), and every request MUST carry the access token of the Telegram user that sent the update, never an identity taken from message text. Only a fixed list of tools MUST be called. Tokens MUST be stored encrypted with `PII_KEYRING` and MUST NOT be logged.

#### Scenario: Not configured
- **WHEN** the MCP server URL or the bot public URL is missing or not HTTPS
- **THEN** ClickUp is disabled
- **AND** every other command keeps working

#### Scenario: Concurrent requests with an expired token
- **WHEN** two requests of one user need a new access token
- **THEN** the refresh token is spent only once

#### Scenario: Refused login
- **WHEN** the server refuses the refresh token or the access token
- **THEN** the user is reported as not connected

#### Scenario: Distinct failures
- **WHEN** the user is not connected, the server is rate limited or it is unavailable
- **THEN** the system raises a distinct domain error for each

### Requirement: Connect and disconnect in private chat

The system MUST handle the authorization link and the confirmation code in private chat only, for registered members. The link and the code MUST be single use, expire in 10 minutes and be stored hashed. The login MUST become active only when the Telegram user who asked for the link sends the code.

#### Scenario: Connect
- **WHEN** a member sends `/clickup` in private chat and is not connected
- **THEN** the system replies with the authorization link
- **AND** the callback page shows a code (`XXXXX-XXXXX`) that the member sends back to activate the connection

#### Scenario: Wrong or expired code
- **WHEN** the code is wrong, expired or sent by another user
- **THEN** the system says so and the user stays not connected

#### Scenario: Group chat
- **WHEN** `/clickup`, `/clickup_disconnect` or a code is sent in a group
- **THEN** the system only asks to continue in private chat

#### Scenario: Disconnect
- **WHEN** a member sends `/clickup_disconnect` in private chat
- **THEN** the stored tokens and any pending connection are deleted

### Requirement: List own open tasks

`/mytasks` and the `list_my_tasks` read intent MUST list only open tasks assigned to the caller, with status, due date and link, delivered to the caller's private chat, cut within the Telegram limit with a notice that there are more. The intent needs no confirmation.

#### Scenario: Not connected
- **WHEN** the caller has not connected an account
- **THEN** the system explains how to connect

#### Scenario: Several workspaces
- **WHEN** the caller's account sees several workspaces and the team has none stored
- **THEN** the system asks an admin to choose one with `/clickup_workspace`
- **AND** stores the choice per team

### Requirement: Create a task with confirmation

`/task <title or note id>` and the `create_task` intent (text or voice) MUST propose a title and destination list and MUST create the task only after the same person confirms, under their account, replying with its link.

#### Scenario: Repeated or expired confirmation
- **WHEN** a confirmation is used twice or after it expires
- **THEN** no second task is created

#### Scenario: Unanswered write
- **WHEN** the create request gets no definite answer
- **THEN** it is not retried and the person is told to check ClickUp

#### Scenario: No default list
- **WHEN** the team has no default list
- **THEN** the system explains that an admin sets it with `/clickup_list`

### Requirement: Turn task notifications on and off

Only a team admin MUST be able to run `/clickup_notify` and `/clickup_notify_off`, inside a forum topic. Notifications cover the team's default list only. The webhook secret MUST be stored encrypted and MUST NOT be logged. Turning them on MUST warn that the group sees task names read with that admin's connection.

#### Scenario: Turn on
- **WHEN** an admin runs `/clickup_notify` in a topic and the team has a default list
- **THEN** a webhook for that list is created and bound to the topic, replacing any previous one

#### Scenario: Webhook refused
- **WHEN** the ClickUp MCP server refuses the webhook
- **THEN** the reply names the ClickUp role or the server's allowed destinations only when that is the cause, and notifications stay off

#### Scenario: Turn off
- **WHEN** an admin runs `/clickup_notify_off`
- **THEN** nothing more is announced, even if ClickUp does not confirm the webhook deletion

### Requirement: Announce important task events

The system MUST refuse an event whose `X-Signature` is missing or wrong, and MUST announce only: task created, assignee added, status changed to one containing "review" or "revisión", and status of type `done` or `closed` unless its name contains "cancel", with the author's name, the task name and link. Only tasks of the configured list are read and announced.

#### Scenario: Redelivery
- **WHEN** the same change is delivered again within 30 days
- **THEN** it is announced once

#### Scenario: New task
- **WHEN** a task is created
- **THEN** its initial status is not announced as a status change

#### Scenario: Cancelled task
- **WHEN** a task moves to a `done` or `closed` status whose name contains "cancel"
- **THEN** nothing is announced

#### Scenario: Admin's connection stopped working
- **WHEN** the task cannot be read
- **THEN** the notice carries the task link and no name
