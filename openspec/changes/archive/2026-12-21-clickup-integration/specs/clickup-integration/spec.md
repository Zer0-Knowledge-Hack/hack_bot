## ADDED Requirements
### Requirement: Isolated per-user tracker access

The domain MUST reach ClickUp only through the `TaskTracker` port. The bot MUST be a public OAuth client of the ClickUp MCP server, every request MUST carry the access token of the Telegram user that sent the update, and tokens MUST be stored encrypted and never logged.

#### Scenario: Not configured
- **WHEN** the MCP server URL or the bot public URL is missing or not HTTPS
- **THEN** ClickUp features reply that ClickUp is not configured
- **AND** every other command keeps working

#### Scenario: Distinct failures
- **WHEN** the user is not connected, the server is rate limited or it is unavailable
- **THEN** the system raises a distinct domain error for each

### Requirement: Connect and disconnect in private chat

The system MUST handle the authorization link and the confirmation code in private chat only, for registered members. Both MUST be single use, expire in 10 minutes and be stored hashed.

#### Scenario: Connect
- **WHEN** a member sends `/clickup` in private chat and is not connected
- **THEN** the system replies with the authorization link
- **AND** the code of the callback page, sent by that user, activates the connection

#### Scenario: Wrong or expired code
- **WHEN** the code is refused
- **THEN** the system says so and the user stays not connected

#### Scenario: Group chat
- **WHEN** `/clickup`, `/clickup_disconnect` or a code is sent in a group
- **THEN** the system only asks to continue in private chat

### Requirement: List own open tasks

`/mytasks` and the `list_my_tasks` read intent MUST list only open tasks assigned to the caller, with status, due date and link, delivered to the caller's private chat, cut within the Telegram limit with a notice that there are more.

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
