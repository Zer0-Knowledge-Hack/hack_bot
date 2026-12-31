# Feedback Inbox Specification

## Purpose

Provides a tenant-scoped feedback and bug observation inbox where team members capture unstructured notes via Telegram (text or voice), retrieve pending observations, and generate consolidated briefings without directly altering GitHub repositories.

## Requirements

### Requirement: Record Feedback and Bug Observations

The system MUST allow authenticated team members to record raw feedback or bug observations scoped to their team, submitted as text or transcribed voice messages. Each note MUST store the raw text, the author's membership identifier, the timestamp of submission, an optional target repository hint, and an initial status of `inbox`.

#### Scenario: Successfully capture a bug note with repository hint
- **WHEN** a team member records a note mentioning an explicit repository hint (e.g. `puls3`)
- **THEN** the system stores the observation in the team's inbox with `repo_hint` set to `puls3`
- **AND** sets status to `inbox`
- **AND** responds with an acknowledgment message confirming the note is recorded

#### Scenario: Successfully capture general feedback without repository hint
- **WHEN** a team member records feedback without mentioning any repository
- **THEN** the system stores the observation with `repo_hint` set to null
- **AND** sets status to `inbox`
- **AND** acknowledges receipt

#### Scenario: Non-member cannot record feedback
- **WHEN** a user who is not a registered member of the team attempts to record a note
- **THEN** the system rejects the operation
- **AND** does not persist any observation

### Requirement: Query Feedback Notes

The system MUST allow team members to list stored feedback notes for their team, optionally filtered by status (`inbox`, `triaged`, `archived`) and by target repository hint.

#### Scenario: List active inbox notes
- **WHEN** a team member requests the list of pending feedback
- **THEN** the system returns all notes with status `inbox` for that team ordered by creation time descending
- **AND** limits the output to fit within Telegram message limits

#### Scenario: Empty inbox returns designated notification
- **WHEN** a team member requests pending feedback but no notes exist in `inbox` status
- **THEN** the system returns a friendly message stating that the inbox is empty

### Requirement: Adaptive State-Driven Feedback Synthesis

The system MUST allow team members to trigger an AI-assisted synthesis of feedback notes. By default, the synthesis MUST operate on all pending notes (`status = 'inbox'`) regardless of elapsed days or intervals between notes, explicitly stating the start and end dates of the included observations. If the user specifies a natural language time window (e.g. "de hoy", "de esta semana"), the synthesis MUST narrow the selected inbox notes to that window. The output MUST group duplicate or related observations, highlight severity or impact, and format actionable suggestions ready for issue drafting, without mutating GitHub.

#### Scenario: Synthesize pending notes across irregular intervals
- **WHEN** a team member requests a summary of feedback for a repository
- **AND** the inbox contains pending notes spanning multiple days or weeks with dormant gaps
- **THEN** the system aggregates all pending notes for that repository
- **AND** generates a structured summary indicating the date span of the aggregated notes
- **AND** does not create any GitHub issues or mutate remote repositories

#### Scenario: Synthesize with temporal narrowing filter
- **WHEN** a team member explicitly asks for a summary "de hoy" or "de esta semana"
- **THEN** the system filters pending notes matching the requested time window
- **AND** generates the summary for that subset

#### Scenario: Synthesize with no notes available
- **WHEN** a team member requests a summary for a repository that has no recorded notes in the target scope
- **THEN** the system informs the caller that there are no observations to synthesize

### Requirement: Triage and Archive Feedback Notes

The system MUST allow team members to mark individual feedback notes or an entire synthesized batch as `triaged` or `archived`, removing them from the active pending inbox. A note can be named by its id or by a prefix of at least 6 characters, as listed. The confirmation MUST report how many notes changed.

#### Scenario: Mark note as triaged
- **WHEN** a team member marks a note ID as triaged
- **THEN** the system updates its status to `triaged`
- **AND** confirms the update to the user

#### Scenario: Unknown or ambiguous note id
- **WHEN** a named id matches no pending note, or more than one
- **THEN** the system says so and archives nothing

#### Scenario: Archive the note replied to
- **WHEN** a team member says "archivá esto", in text or by voice, replying to a bot message (or quoting a line of it) that shows one note id
- **THEN** that note is archived
- **AND** if the member also describes another note, gives a position or asks for all the notes, the system asks for confirmation first

#### Scenario: Archive the note taken from the message replied to
- **WHEN** a team member says "archivá esto" replying to a message that contains the text of a pending note
- **THEN** the system shows that note and archives it only after confirmation
- **AND** ids are read only from the bot's own messages, where the bot writes them

#### Scenario: Reply to a list with one note still pending
- **WHEN** a team member says "archivá esto" replying to a list of several notes of which only one is still pending
- **THEN** the system shows that note and archives it only after confirmation

#### Scenario: Archive a described note
- **WHEN** a team member refers to a note by what it is about or by its place in the list
- **THEN** the system shows the note it understood and archives it only after confirmation
- **AND** if several notes fit, lists them and archives nothing
- **AND** a description made only of filler words ("esta nota", "el bug") counts as no description

#### Scenario: Position in a list with notes already archived
- **WHEN** a team member replies to a list with a position ("la segunda") and some of its notes are no longer pending
- **THEN** the position is counted over the notes the list shows
- **AND** if the note in that position is no longer pending, the system says so and archives nothing

#### Scenario: Archive several notes
- **WHEN** a team member asks for all the notes, or replies to a list without saying which one
- **THEN** the system asks for confirmation with the number of notes
- **AND** once confirmed, archives only the notes that were pending when it asked

#### Scenario: Unclear note
- **WHEN** the note cannot be told and more than one is pending
- **THEN** the system asks which one and archives nothing
