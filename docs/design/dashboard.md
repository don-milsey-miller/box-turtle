# Dashboard: navigation and first-run experience

> The one design guide for the dashboard. [Look and feel](#look-and-feel) holds the shared rules every screen follows
> (colours, type, words, feedback, motion); the rest describes what each page shows and how a first-time user gets
> to a running turtle. Change a rule here, not in a page's own section, a test or a skill.

Concept mockup (a visual reference, not a specification): [dashboard-concept.png](dashboard-concept.png).

Logo: [../images/box-turtle-logo.png](../images/box-turtle-logo.png) (full-size source:
`box-turtle-logo-source.png`). The dashboard uses a 352 px copy in the left menu (`public/logo.png`, shown at
176 px) and the turtle's face as the tab icon (`favicon-32.png`, `favicon-64.png`).

## Principles
- **Plain language.** "Turtle", "profile", "workflow", "workspace", "shared files". No VM ids, slots, cgroups or
  vsock on main screens; those live under **Advanced** sections.
- **Two separate states for every turtle**, always shown as words, never colour alone:
  - **Turtle** (the virtual machine): Queued, Starting, Running, Stopping, Stopped, Failed.
  - **Task**: Idle, Working, Waiting for you, Done, Failed.
- **Connections**: Connected, Not connected, Needs attention.
- **What needs you comes first.** A "Needs your attention" block appears at the top of Overview and Activity only
  when a person must act (sign-in, access, approval, a blocker turtles couldn't solve). Routine retries and turtles
  helping each other stay in Activity history.
- **"Waiting for you" also reaches you outside the page** (owner, 2026-12-10): a desktop notification and a sound,
  saying which turtle needs what; clicking it opens that turtle. Routine events never notify.
- **The model stopped answering** (#39): when a turtle's model calls fail and Box Turtle's own retries (after 2 and 5
  minutes) didn't help, its task is Waiting for you. The turtle page and the run view show "… needs you: the model
  stopped answering", the reason, and **Continue** (tries again in the same conversation). A refused sign-in links
  to Connections.
- **It may be finished: it hasn't reported** (#65): when a turtle's model stops without running `bt-task` while its
  task is Working, Box Turtle reminds it with fixed text (at most twice since its last report; Activity records each
  reminder). If it still hasn't reported, the task shows **May be finished** (overview, turtle list, turtle page, run
  view; counted under Need you) and the card "… may be finished: it hasn't reported" offers **Mark done** (your word
  instead of a report; not for workflow steps, whose hand-off comes from the turtle), **Ask it to report** (one more
  reminder) and **Cancel task**. Box Turtle never judges whether the work is done: the person reads the terminal.
- **The terminal is first-class.** Every running turtle has an **Open terminal** action that shows Pi's own
  interface. There is no separate chat in the dashboard.
- **Basic first, advanced folded.** Forms show what most people need; the rest is behind "Show advanced options".
- **Accessible.** Real buttons, links and labelled fields; 44 px targets for primary actions; text contrast at least
  4.5:1; usable by keyboard.
- **Desktop only** (owner, 2026-12-10). Box Turtle runs on and is used from the computer it's installed on; phones
  and tablets are not a target. Layouts should still cope with a narrow desktop window.

## Look and feel
The shared rules for every screen (#134). A page's own section below adds only what is particular to it. The
stylesheet (`public/style.css`) defines each colour once as a theme variable; use the variable, never a raw colour.

### Brand and surfaces
- **Logo and accent:** keep the Box Turtle logo and its green. The green is the brand accent: the primary button,
  the current page in the menu, focus rings, links that act.
- **Surfaces:** warm off-white in light mode, charcoal in dark mode. The theme follows the computer's setting
  (`prefers-color-scheme`); there is no theme switch.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#f7f6f2` | `#161a18` | Page background |
| `--card` | `#ffffff` | `#1e2421` | Cards, dialogs, panels |
| `--fg` | `#1f2421` | `#e6e9e7` | Text |
| `--muted` | `#6b716d` | `#9aa19d` | Secondary text, neutral states |
| `--line` | `#dcdad3` | `#333b37` | Borders, dividers |
| `--accent` / `--accent-fg` | `#2f6f4f` / `#ffffff` | `#5fb38a` / `#0c1410` | Brand: primary button, focus |

### Status colours
Four colours, each with one meaning, in both themes. Every status is also written as a word (never colour alone),
and the colour sits on the word's border or text, not as a large fill.

| Meaning | Token | Light | Dark | For |
|---|---|---|---|---|
| Working | `--run` | `#1f5fa8` | `#6aa8e8` | Starting, Running, Working, Running tests |
| Complete | `--ok` | `#2f6f4f` | `#5fb38a` | Done, Merged, Connected |
| Needs you | `--warn` | `#9a5b00` | `#e0a040` | Waiting for you, Approve, May be finished, Needs attention |
| Failed | `--bad` | `#a3271f` | `#ef7a70` | Failed, Lost, Rejected |
| Neutral | `--muted` | `#6b716d` | `#9aa19d` | Queued, Blocked (waiting for another issue), Stopped, Idle, Off |

- Each colour measures at least 4.5:1 against both `--bg` and `--card` in its theme (lowest: muted on light `--bg`,
  4.61). Check a new colour against both before using it.
- Amber is only for "a person must act". Work that is queued, ready and waiting its turn, or waiting for other work
  is neutral, even when it waits a long time.
- A busy badge or button ("Starting…", "Merging…") is filled with `--run` and its text uses `--run-fg`; the step a
  run is on is outlined in `--run`.
- A healthy thing that is simply on (Connected, a trigger Watching, a backup On) is green: it's in the state you
  wanted, not working on something.
- Complete and the brand share a green. A green status is always a word in a badge, so it doesn't read as a button.

### Type and spacing
- **Font:** the computer's own (`system-ui`), 14 px, line height 1.45. Code, logs and file contents: monospace.
- **Sizes:** page title 26 px; section heading 16 px; body 14 px; badges, hints and secondary text 12–13 px. Don't
  add other sizes.
- **Spacing:** 4 px steps (4, 6, 8, 10, 12, 16, 20, 24). Cards pad 20 px × 24 px; rows and list items 8–12 px.
- **Corners:** cards and dialogs 10–12 px, controls 6–8 px, badges fully round.
- **Targets:** primary actions at least 44 px tall; other controls at least 24 px.

### Words
- Use the product's terms and only those: **turtle**, **profile**, **workflow**, **run**, **step**, **trigger**,
  **project**, **workspace**, **shared files**, **connection**, **extension**. Not "agent", "VM", "job", "pipeline"
  or "task runner" on main screens; infrastructure words (VM id, slot, cgroup, vsock) live under **Advanced**.
- **Status copy says what is true, directly:** "Running tests", "Waiting for your approval", "Failed: the tests
  didn't pass". Not "Something went wrong", not "Oops", no exclamation marks.
- **Say what to do next** when a person must act, with the button that does it next to the words.
- Buttons are verbs that say what happens: **Start run**, **Approve and merge**, **Retry**, not "OK" or "Submit".
- Sentence case everywhere (buttons, headings, badges).
- Numbers only when the total is known: "2 of 4 steps done". If the total isn't known, say what is happening
  without a count.

### Feedback: acknowledged, then confirmed
Every action shows that it registered at once, then shows the outcome when Box Turtle confirms it. A person never
clicks and sees nothing.

1. **At once (same frame as the click):** the button turns busy with an "-ing" word ("Starting…") and is disabled
   so it can't be pressed twice. Nothing claims success yet.
2. **Confirmed:** when the service or runner reports, the status changes to the confirmed word ("Running"), with
   the colour for its meaning.
3. **If it fails:** the busy state ends, the status says what failed and what to do, and focus stays on or near the
   control so the person can try again.
4. **Meaningful activity** while it runs: the step or steps working now, by name ("Now: Test the pull request"),
   and how far it is when the total is known ("2 of 4 steps done"), never a bare spinner for longer than a moment.

A run is **Starting…** until the host confirms that a turtle of the step it is on has launched; only then is it
**Running**. A pending launch is never shown as Running: on the run page, in the Runs lists and on the workflow's card.

Example, starting a run (the badge, then the run's details line):

| Moment | Button | Status | Details | Colour |
|---|---|---|---|---|
| Before | **Start the run** | (none) | | — |
| Click | **Starting…** (disabled; a second press does nothing) | | | — |
| Elsewhere meanwhile | | Starting… | Starting: Plan · 0 of 2 steps done | Working (blue) |
| Host confirms | (the run page opens; **Pause** and **Cancel run**) | Running | Now: Plan · 0 of 2 steps done | Working (blue) |
| The next step launches | | Starting… | Starting: Build · 1 of 2 steps done | Working (blue) |
| Finished | **Delete run** | Done | (no count once every step is done) | Complete (green) |
| An action is refused | the button comes back | the state before | the reason, in words | as before |

**Pause**, **Continue**, **Cancel run**, **Remove from the line** and **Delete run** work the same way: the button
and the badge say "Pausing…", "Continuing…", "Cancelling…" at once, the other buttons are off, the page's own refresh
doesn't draw over it, and the confirmed state replaces it. **Start** on a turtle and **Retry** on a project issue say
"Starting…" and "Retrying…".

Example, an approval:

| Moment | What the person sees | Colour |
|---|---|---|
| Run waits | "Waiting for your approval" in the run, in **Needs your attention** and as a desktop notification; **Approve and merge**, **Send back**, **Reject** | Needs you (amber) |
| Click **Approve and merge** | **Merging…** (disabled, busy) | Working (blue) |
| Merge confirmed | "Merged" with a link to the pull request; the attention item disappears | Complete (green) |
| Merge refused | "Couldn't merge: the branch changed after the tests" and what to do | Failed (red) |

### Layout priority
- On every page and in every run, the **current task, its status and the next action** come first and are the
  largest. Logs, terminals and machine details are one click away (a disclosure, a tab or **Advanced**), never on top.
- What needs a person goes in **Needs your attention** (see Principles), not only in the page that raised it.

### Mascot
- The turtle is the mascot. The full logo stays in the menu; everywhere else it is the turtle's **face**
  (`favicon-64.png`, shown round at 28–64 px), so the logo never appears twice on a screen.
- Where it appears, and only there:
  - **First run:** beside the title of "Finish setting up Box Turtle".
  - **Empty pages:** beside the first action: no turtles yet (**New turtle**), no workflows yet (**New workflow**),
    with one sentence saying what the thing is.
  - **Confirmed completion:** beside the run's **Done** badge. When you watch a run finish, the face nods once (0.6 s);
    a run that was already done shows the face without the nod, and the page's refresh never nods again.
- Never on errors, warnings, a cancelled run or anything a person must act on (approvals, questions); never as
  decoration on working screens; never more than one on screen. Always decorative (`alt=""`): the words beside it say
  everything.

### Motion
- Motion only confirms that something changed or is working: the spinner in a busy button or badge while an action
  is carried out, the step a run is on (it pulses three times when it starts, then stays outlined), the completion
  nod. Nothing loops for long: a quiet page doesn't move at all.
- **Reduced motion** (`prefers-reduced-motion: reduce`): every animation and transition stops (one rule at the end of
  `style.css`); the words and colours carry all the feedback (a busy badge keeps "Starting…" without the spinner, the
  current step keeps its outline, Done keeps its face). Nothing may be shown *only* by motion.

### Checking a change
Check every dashboard change in light and dark mode at desktop sizes (1366 × 768 and up): an accessibility scan
(axe), a keyboard-only pass through the changed task, and a look with reduced motion on. Report anything a check
can't judge (whether the words make sense) as needing a person.

## After an update
An open page notices when central command was updated (`./onboard.sh`) and reloads itself, so nobody keeps using an
old page. It never reloads over your work: while you are typing, a dialog is open, a workflow has unsaved changes or
a terminal is open, a bar at the top says "Box Turtle was updated. This page is the old version." with **Reload now**.

## Navigation
A persistent left menu: **Overview, Turtles, Workflows, Connections, Activity, Settings**. Its footer shows system
status in one line ("System: OK · 2 of 4 turtles running · Memory 1.2 of 5.0 GB"), linking to Settings.

## Pages

### Overview
- **Needs your attention** (only when non-empty): who, what they need in their own words, the workflow, and the
  action: a turtle's question has a **Your answer** box with **Send answer** (the answer goes into its conversation
  and it carries on), and **Open terminal** for more; a model that stopped answering has no box. A run waiting for
  your approval, or paused, is listed with **Open the run**, and counts under Need you.
- **Counts:** turtles (running/stopped), workflows running, tasks done in the last 24 hours, items needing you. Each
  links to its page.
- **Active workflow:** its steps left to right with each step's task state; the conditional return ("If tests fail,
  back to Developer, at most 3 rounds, then ask me").
- **Turtles:** running first, then stopped; name, role, turtle state, task, time, Open terminal / Stop / Start.
- **Side column:** quick actions (Start a turtle, Create a profile, Assign a task, Build a workflow), connection
  status, recent activity.

### Turtles
- Tabs: **Turtles** (the ones that exist) and **Profiles** (reusable roles).
- **Turtles:** table of name, profile, turtle state (with Queued showing why: "waiting for memory"), task, workflow,
  workspace use, actions. Filter: All, Running, Stopped, Needs attention.
- **Profiles:** cards with name, Example/Custom, one-line role, access summary, Start / Edit / Duplicate. Import and
  export a profile as a file (for an optional coding agent to draft one).
- **New profile** opens the profile editor.

### Turtle detail (from any turtle name)
- Header: name, **Turtle** and **Task** states side by side, workflow; actions **Open terminal**, Assign a task, Stop
  (Start when stopped; starting may queue).
- What it is asking, when it waits for you.
- **Terminal** opens in the page, with Full window; closing it leaves the turtle running; `/quit` stops it.
- Current task with steps so far; this turtle's activity.
- Side: role (links to profile), turtle (running time, when it will stop, workspace use), shared files of its
  workflow, access (and that the main-branch rule is a guard), **Advanced** (VM id, memory, CPUs, slot, image, console log).
- **Model** (#44, ADR 0033), in the side card: the model it uses and where that comes from ("from its profile", "the
  default", "its own choice"). **Change model** offers "Use its profile's model (now: X)" first, then every model on
  every connection; it applies from the turtle's next task. The current task shows the model it started with, which
  it keeps until it ends (Resume included).
- When a turtle's model call waits because its model server's streams are all in use, its Turtle state says
  "Running: waiting for <server> (busy)" (here and in the Turtles list). After 10 minutes the call fails and the
  model watch tries again, then asks the person. A model the server doesn't have stops the task at once, naming the
  server and the model; a task keeps the model it started with, so the fix is to add the model on the server and
  Continue, or cancel and choose another.

### Profile editor
- **Basic:** name, role in one line, responsibilities, instructions (added to Pi's own), connections (ChatGPT always;
  GitHub repositories and GitLab projects, with one choice of read only or read and write for both).
- **GitLab projects** (ADR 0045): shown once GitLab is connected, or when the profile already has one. A tick box per
  project Box Turtle has tokens for and per project of the profile, named by the path's last part (the whole path on
  hover); "(tokens made on approval)" for one without tokens yet, "(GitLab not connected)" when GitLab isn't. An
  **Add project** field takes `group/project` (Enter adds it ticked; the editor stays open; a wrong form says what to
  give). The approval text for a GitLab project says Box Turtle refuses approving and merging, and that pushes to main
  are blocked in the turtle and by GitLab's protection of main; the GitHub merge warning appears only for GitHub.
- **Main on GitLab** (#157): with read and write, the editor says per GitLab project whether main is locked
  (**Main locked**; not locked, with why and a **Lock main** button; or **Can't tell**, with why), that Approve and
  merge on GitLab needs it, and, always, that GitLab Maintainers and Owners can still merge in GitLab's own pages.
  **Lock main** reads **Locking…**, then the line says "Locked main in …" and focus moves to the next **Lock main**
  or to that line; a refusal (a rule Box Turtle didn't make) is shown beside the button, which keeps focus.
- **Extensions** (#82, ADR 0034): under Connections, a tick box per installed guest tool ("a tool that runs inside the
  turtle") and per permission of each connected service, in the extension's own words. A ticked permission that
  declares limits shows a field per limit (a list as comma-separated words, a number, yes/no/any; empty means not
  limited). A disabled extension says "(disabled: turtles get it once it is enabled)". A grant this computer can't
  show (the extension isn't installed, or no longer has that permission) stays ticked with "needs <extension>" and is
  kept unless unticked. The profile list's Access column names a profile's extensions, with "needs <extension>" or
  "(disabled)".
- **Approval:** widening access (a new repository, read to write, a new extension permission or tool, or a wider or
  dropped limit) shows what it allows and needs an explicit "I approve this access" before saving. A narrower limit
  (a shorter list, a limit added) needs none; a changed number does, as Box Turtle can't tell which way it narrows.
  Turtles can never widen their own access.
- **Lock main:** for each repository with write access, whether main is locked (only merges you approve can update
  it) and a **Lock main** button; if merging isn't set up, a link to Connections; for a private repository on
  GitHub Free, that GitHub can't lock it.
- **Advanced:** project rules (`AGENTS.md`), input files (to `/work/inputs`), memory (automatic 512 MB, or more),
  model, workspace size, export, import, duplicate, delete.
- **Model** (#44): one list. First "Use the default model (now: X)", then ChatGPT (Automatic and the model ids Pi
  knows), then each model server's models. A choice the connections no longer have shows as "missing" and can't
  be saved. A profile imported or restored with a model server this computer doesn't have shows "Not set up here:
  <model> on <server>"; saving keeps it, and its turtles don't start until a server with that name is added (part 4).
- Errors appear next to the field, in words that say how to fix them.
- Save, **Save and start**, Cancel. Changes apply at the next start.

### Workflows (built: #10, #11; canvas and parallel steps: ADR 0031; studio: ADR 0032)
Three faces, so that designing a workflow feels like drawing a process, not configuring a system:
- **Library** (`#workflows`): a card per workflow with a small picture of it (boxes, arrows, dashed send-back lines),
  its name, description, number of steps and a badge for a run that is going (**Running**, or **Needs you** when an
  approval waits or a turtle in it asked you something). **Open**, and a ⋯ menu: **Duplicate** ("Name (copy)", opened
  at once), **Rename…**, **Export**, **Delete…** (refused while a run is going). A search box filters by name and
  description as you type. **New workflow** opens a chooser: **Blank** (one empty step) or a template with its
  picture (**Plan, build, test**, **Parallel review**, **Make a change**); a template is made from the example
  profiles, creating turtles where needed, and opens ready to run. **More**: Import a workflow file…, Draft with a
  coding agent…. A second tab, **Runs & automation** (`#runs`), shows every run and the Automatic runs card, with a
  badge when runs are going or need you. Each row of a Runs list (here and on a workflow's Runs tab) has a small
  picture of the run's steps, each box coloured by its state (complete filled green, working outlined green, needs
  you amber, stopped red, waiting grey), with the counts in words for screen readers ("2 of 5 steps complete, 1 needs you").
- **Designer** (`#workflow/<id>`, `#workflow/new`): takes the whole window (the main menu is hidden; **← Workflows**
  leads back). Top bar: the name and description, editable in place, the saved state ("Not saved yet" / "Unsaved
  changes" / "All changes saved"), **Save** and **Run…**. Tabs **Design**, **Runs** (this workflow's runs, with how
  many are going; `#workflow/<id>/runs`) and **Triggers** (`#workflow/<id>/triggers`); Runs and Triggers wait until a
  new workflow is saved.
- **Monitor** (`#run/<id>`): the run page, described under **Run page** below.
- **Run…** asks for a goal and lists what each step does (title, turtle, what it comes after, the first sentence of
  its instructions), saying that a turtle asks you if the goal conflicts with its step (#40), and warns when steps
  that can work at once need more memory than this computer has for turtles (they will take turns). Empty library:
  "Press New workflow to start from a template or from one empty step".
- **Workflow files** (built: #12): **Export** (in a workflow card's ⋯ menu) downloads a
  [workflow file](../workflow-format.md) with the profiles it uses. **Import…** checks a file and opens a review:
  the workflow, each step with its effective GitHub access and tools, the profiles and turtles it would add (New or
  Uses yours), a profile's model server that isn't set up here, and any new GitHub access, which needs "I approve this access" before Import turns on. Nothing is saved
  before Import; nothing starts. **Draft with a coding agent…** takes an objective and writes a request (format,
  rules, your current profiles) to copy into your own coding agent. Box Turtle runs no AI and has no chat (D8).
- **Design (the canvas)** has three parts. Left, a narrow palette: **Add a step** (**Turtle task**, **Your
  approval**; pressed, the new step is placed to the right of the selected step and connected after it; dragged
  onto the canvas, it follows the pointer and is placed where it is dropped: onto a step, it comes after that step
  (placed to its right); on empty space, it stays where it was dropped, not connected yet; Escape, or dropping
  outside the canvas, adds nothing), the things to fix,
  the memory note, and a few lines on how to build a flow. Middle, the canvas, which gets all the remaining room.
  Right, **step settings**, which appear only when a step (or a connection) is selected and close with × or Escape.
  - Steps are boxes on a dotted canvas; solid lines with arrows show what comes after what, dashed orange lines show
    send-back (the box that sends work back says "↩ back to Build, at most 3 rounds, then ask me"). Each box has a
    top line saying what it is (**Turtle task** or **Your approval**) and its step number (in run order), then its
    name, its turtle (and "busy" when it is), and "starts the run" for a first step. Tools and GitHub access are in
    the step settings, not on the box.
  - Floating on the canvas: **Undo**, **Redo**, **Tidy up** (lay out left to right again) and **Keys** (the controls)
    top left; zoom −/+, the zoom level and **Fit** bottom right; a status chip bottom left ("✓ Ready · 4 steps", or
    "● 2 things to fix", which opens the first step with a problem).
  - Mouse: drag a box to move it (it snaps to a 20 px grid); drag empty space to pan; the wheel zooms (40–150%).
    Drag from a box's right-hand dot onto another box to make that one come after it: the line follows the pointer,
    the target lights up, and red with a message if it would make a loop (refused). Or click the dot (it grows) and
    then click the step that comes next; Escape cancels. Click a line to select it; the settings offer **Remove this
    connection**, or press Delete.
  - Keyboard: every step is a button (Tab moves between them, Enter selects); arrow keys move the focused step 20 px
    (Shift: 100 px); Delete removes it (the steps after it then come after the steps before it, so a line stays
    joined); Ctrl+Z / Ctrl+Shift+Z undo and redo (up to 50 changes); Ctrl+S saves. **Comes after** in the step
    settings connects steps without the mouse; it doesn't offer steps that would make a loop. Connecting dots are at least
    44 px to aim at, at any zoom.
  - Selecting a step opens its settings, the common ones first: **Step name**, **Who does the work?** (the turtle,
    with whether it is free), **What should this turtle do?**, **Comes after**. Two sections stay closed until
    asked for: **Advanced** (send back to, only turtle steps it comes after, and rounds; who it can message;
    narrower repositories / read only / tools) and **What this step can do** (three layers: Always, From the
    profile, This step only; the effective tools and GitHub access). Then **Remove step**. A saved workflow opens
    with no step selected (the whole canvas); a new blank one opens on its first step's settings.
  - Problems (no turtle, a turtle twice, a loop, an approval first, more than 4 steps that could work at once, no
    name) are shown on the step itself (red outline, "!" and the words) and listed in the palette ("To fix before saving"); each item in
    the list selects its step. They block saving. A note in the palette says when the steps that can work at once need
    more memory than this computer has for turtles.
  - Leaving a workflow with unsaved changes (← Workflows, another page) asks **Save**, **Don't save** or **Stay
    here**; closing the tab asks too. Moving between its tabs doesn't.
- **Run page** (built; the monitor): like the designer it takes the whole window; **← Its workflow** leads back to
  the workflow's Runs tab (or **← Runs**). Top bar: the workflow's name, when the run started, its state (Waiting in
  line, Running, Paused for you, Waiting for your approval, Done, Cancelled) and its actions; then the goal and
  "2 steps working at once". A goal from a GitHub issue shows the goal on its own line, then the issue's text and
  what the step was told folded below it (closed at first; line breaks kept). What needs you comes first, above the
  steps: a step's question has the same **Your answer** box as Overview; an approval step that ends the run says
  **Approve and merge**, links the pull request, the tested commit and any report file, and says whether the pull
  request is still at the tested commit. Then the same canvas, read only (pan and
  zoom), with compact boxes: the top line of each says its state in words (**Complete**, **Working**, **Waiting**,
  **Needs you**, **Stopped: needs you**), then its name and turtle. Working steps are outlined and gently pulsing
  (no pulse with reduced motion), a step waiting for you is amber, a stopped step red. Selecting a box (each is a
  button) shows that step beside the canvas: state, turtle, what it comes after, send-backs used, messages sent and
  received, **Open terminal**, its report or question, its hand-off, **Previous reports** (earlier rounds of the step,
  folded) and what it was asked to do. **Steps so far** shows every report; one longer than 3 lines shows its start
  with "…" and **Show all**, except a send-back reason, which starts open. The selection follows
  the work: the step that needs you, else one that is working, else the last one that finished, moving on as the run
  does; once you pick a step yourself your choice is kept while the page refreshes. While the run waits for its own
  final approval, a **Needs you** box for it ("Approve and merge", "You approve the run") follows the last steps and
  is selected. The flow opens fitted and centred in the canvas. A Complete step whose turtle is still up says its
  terminal is still open (it stops by itself when idle), not Running. The top bar shows when the run was made; the
  details line adds when it started only if it waited in line first.
  What it is waiting for or why it paused (with the stopped steps), with **Pause**, **Continue** and **Cancel run**
  (a finished run has **Delete run**: its workspaces, shared files, messages and step history go at once). An
  approval step waiting in one branch gets its own panel (what the steps before handed off, your note, **Approve**,
  **Send back**, **Reject**) while the other branches keep working. The final approval panel lists every pull request
  (tested commit, same commit?, GitHub's merge state, merged ones marked); with several, it says one Approve merges
  them all (one every 10 seconds) and **Send back** asks which step; **Approve and merge**, **Send back** with a note, **Reject**; a pull
  request you already merged on GitHub at the tested commit counts as merged. A GitLab change shows as a merge
  request (`!N`), links to GitLab, adds GitLab's pipeline and **Main locked?** (Yes; No, with why and where to lock it;
  Can't tell), and **Approve and merge** stays off until main is locked. A merge request merged in GitLab at the tested
  commit while the run waits ends the run as done, shown as merged in GitLab by @who, outside Box Turtle's approval
  (never as yours). After a decision the panel goes and focus moves to the run's heading. The page opens at once: what GitHub
  says about each pull request is filled in a moment later ("Checking GitHub…", Approve off until then) and renewed
  about every 20 seconds; Approve always asks GitHub again before it merges. While a decision is carried out the panel
  says so: the pressed button reads **Merging…** (or Approving…, Sending back…, Rejecting…), the other choices are off,
  a line says "Your approval was received", what is happening and how long it takes, counting the seconds, and the
  run's state at the top reads Merging…. If it fails, the choices come back with the reason. Every other tab or window
  open on the run says the same within a few seconds, with "pressed in another tab or window", and offers no choice
  until it is done (Checking… while GitHub is asked about each pull request, then "Merging pull request 1 of 2").
  Activity records the approval the moment it is pressed, before GitHub has answered. Then every message between its
  turtles with its delivery state, and the steps so far.
- Turtles in one run share files and can message each other; nothing crosses between runs.
- **Triggers** (#25, ADR 0030; the workflow's Triggers tab, once it is saved): it lists each
  trigger: what it watches ("Label **go** added to an issue on owner/app", "New issue on owner/app"), the first line
  of its goal, its status (**Watching**, checked 40 s ago; **Off**, with why if it turned itself off; **Action
  required**; **Retrying**; **Waiting for GitHub** at a rate limit; **May have missed events**, with Dismiss), an
  On/Off switch (one switch that says On or Off; no separate badge), **Edit** and **Remove**. A label the
  repository doesn't have is said in red with a link to its labels page ("nothing can start this"). A GitHub trigger
  says when it keeps the issue up to date. A step whose turtle can't read the trigger's repository is named, with what
  to do ("give the Planner profile read access", linking to Profiles). **+ Trigger** opens a dialog: repository (only those the workflow's
  turtles can reach), what starts a run (a label is added to an issue / a new issue is opened), the label, the goal,
  and a preview of what the turtles get (the goal, then the issue, its text marked as written by someone else). The
  dialog says: only people start runs (labels added by apps and issues from people outside the repository don't
  count), and turning it on starts from now (nothing that already happened starts a run). **Keep the issue up to
  date** (on by default): Box Turtle comments on the issue when the run starts, needs you (an approval, or a step that
  has waited 3 minutes for an answer) and ends, closes the issue when the run merges its code, and removes the
  trigger's label when the run ends.
- **Project triggers** (#127, ADR 0043): in the list a project reads "Project: issues in
  milestone **Download queue v2** on owner/app, in dependency order" (or "in label **…**"), with the On/Off switch,
  **Issues**, **Edit** and **Remove**. The trigger dialog's **What starts a run** has a third choice, **A project**:
  then **The project's issues** asks for a milestone (its title, such as v1.1, or its number from …/milestone/3; a title is looked up and saved as
  the number) or a label, a note says how
  issues are ordered and who can start work, **Keep the issue up to date** is on and can't be turned off (it says
  why), "Turning a trigger on starts from that moment" is hidden (issues already in a project count), and the preview
  says "It is the next ready issue of a project". Bad settings are refused in the dialog with what to do (neither a
  milestone nor a label, a milestone number that isn't one, a second project on a repository). **Issues** (a
  disclosure button, `aria-expanded`) opens the project's issues under its row, read from Box Turtle's last read:
  **Needs you** (held, with why and **Retry**; can't tell, with why), **Going now** (in line, running, waiting for
  your approval, paused, with a link to the run), **Ready, waiting their turn**, **Blocked** (why, each issue it waits
  for linked to GitHub), then folded away **Done, closed and not run** (done says "Closed as completed on GitHub";
  closed as not planned, tracking issues, issues opened by apps or by people outside the repository). Each issue
  number links to GitHub. **Retry** asks first, says what it does, and keeps focus on **Issues**. An empty project
  says to add issues on GitHub; a failed read shows what was read last and when. The list refreshes every 10 seconds
  without redrawing under your keyboard focus. While on it
  says **Working**, "Issue #2 is in line. Checked 1 min ago: 1 ready, 1 blocked, 1 done." (or running, waiting for
  your approval, paused), **Watching** with "Nothing can start: every open issue waits for something." or "Nothing
  left to start.", **Reading** before the first read, **Too many issues** past 1,000, and read failures as other
  triggers (**Action required**, **Retrying**, **Waiting for GitHub**). With held issues and nothing ready it says
  **Needs you** and "One issue is held after a run that didn't merge: open Issues on the workflow's Triggers tab to see
  why and retry." A project's run says on the run page that it
  was started by "issue #2, the next ready issue of the project in milestone …", and that the front of the line
  skips it if it was closed, left the project or is no longer ready. Turning it on says that issues already in the
  project count. After any trigger's switch, keyboard focus stays on that switch.
- **Triggers on GitLab** (#158, ADR 0045): a trigger on a `gitlab:` project reads like a GitHub one, and every
  word, link and hint follows the trigger's provider. **Where events come from** names the providers the workflow's
  turtles reach ("GitHub or GitLab"). For a GitLab project the dialog says the order comes from "each issue's
  "Blocked by:" line", the milestone hint shows GitLab's address (…/-/milestones/3) and that group milestones can't be
  used, the people hint says only Developers and above start runs, the project hint gives the `Blocked by: #12, #15`
  form and that a closed issue counts as done unless moved or a duplicate, and the default goal and preview say
  "GitLab issue". Changing the repository switches the words (and a default goal) at once. In **Issues**, numbers and
  the issues named in reasons link to the connected GitLab, done issues say "Closed on GitLab", and the hint says to
  change the "Blocked by:" lines on GitLab.
- **Triggers from connected services** (#81, ADR 0034 §7): the dialog starts with **Where events come from**:
  GitHub (when a turtle reaches a repository) and each enabled service with a trigger this workflow's turtles have
  the permission for. A service shows **What starts a run** (its triggers this workflow can reach; the permission it
  needs is named, with "it gives no access of its own"), **Only events where** (a field per declared filter: a list
  with Any, a number, text, or Yes / No / Any; empty means any), **Replay** (off by default: "when turned on, events
  the service still holds count too"), the goal ("Handle the event below.") and the preview (the goal, the event's
  name, time and reference, then its filter fields fenced as written by someone else). An existing trigger's source
  can't change. In the list a service trigger reads "**Actionable message** from Mail (category = invoice)", with
  "replay on" when it is, and the same statuses (Watching, read 10 s ago; Off and why; Retrying; May have missed
  events).
- **Automatic runs** (#25, in All runs above the runs table, once a trigger exists): "On: Box Turtle checks GitHub
  every minute" or "Paused", with **Pause automatic runs** / **Resume**; **Running now** (the run, its issue, its
  state); **Next in line**, first in first out, each with its issue, workflow, why it is waiting ("after Fix issues,
  waiting for your approval") and **Remove**; **Recent** outcomes (Done, Skipped and why, Cancelled); and every
  trigger with its workflow and status. In Runs, a queued run shows **In line (automatic)**; the run page says
  "Started by the label go on issue #12" with a link to the issue, or "Started by the Mail event **Actionable
  message**" with its time; a queued one says what is checked at the front (the service confirms the event still
  counts, and a turtle still has the permission).

### Connections (#34)
- **Header:** "Connect and manage the services your turtles and workflows use", with a folded "How your keys are kept".
- **Summary bar:** connected services (of the connections Box Turtle supports), repositories turtles may use, backups
  (On / Off / Not set up / Last backup failed), last checked (only once every connection has answered) and Refresh.
  All from real state.
- **Toolbar:** All / Connected / Available (supported but not set up) with counts; search by provider, connection or
  capability; **+ Add connection** opens the catalog.
- **Provider cards**, grouped by service. Desktop: OpenAI about 38% and GitHub about 62% wide; they stack when the
  window is narrow, without horizontal scrolling. Each card: logo, name, description, status.
  - **OpenAI**, ChatGPT subscription: account, pass for turtles, used by; folded "Details and permissions" (how
    signing in works); **Sign in** / **Reconnect**; Disconnect in a ⋯ menu.
  - **GitHub**: three connections as sub-cards, each with its own state, a line of essentials and Set up / Manage /
    Fix: **Turtle access** (repositories, 1-hour passes), **Approved merges** (ADR 0024; the owner's own app, marked
    with a shield and a "Can merge into main" tag, no warning colour: turtles never get it; needs Turtle access first) and **Backups** (#14, ADR 0025:
    repository, automatic on/off, last backup; #159: a choice of **GitHub repository** or **GitLab project**, one at
    a time, marked "(backups go here now)"; GitLab takes the project's path and shows the project, the backup token's
    role and renewal, and the checks; switching says that earlier backups stay where they are and Restore reads only
    the chosen destination, which the restore dialog names). Folded **Repository details**: which repositories each connection
    covers, and the backup repository ("backups only").
- **Side panel** per GitHub connection (from Manage, Set up, Fix or the catalog): the full setup steps and settings,
  with Disconnect and its confirmation naming the effect. Disconnecting one GitHub connection leaves the others.
- **Model servers** (#44, ADR 0033): a card for OpenAI-compatible servers (Ollama, vLLM, llama.cpp, hosted ones),
  under the OpenAI and GitHub cards. Each server is a sub-card: name, address, number of models, key set or not,
  streams at once, what uses it, and **Manage**. **Add a model server** is in the card and in the catalog (it can be
  added more than once). Status: Connected (it has models), Action required (no models yet, refreshing failed, or
  **Enter its API key**: restored from a backup that says it had one). Names are unique (case doesn't matter) and
  "ChatGPT" is taken: files and backups name servers.
- **Model server side panel:** name, base URL (the service root, like `http://127.0.0.1:11434`, or an API base
  ending in `/v1`), API key (optional; never shown again: "A key is set" with **Remove the key**), streams at once (0 =
  no limit; 1 suits a single local GPU or CPU). Changing the address needs the key again. Then **Models**:
  **Refresh models** (asks the server; says plainly what went wrong), a table of models (id, where it came from:
  listed by the server, added by you, or no longer listed; context window and max output if set; **Settings**;
  **Remove**), and **Add a model id** for a server that can't list them. A model's settings: context window and
  max output in tokens (prefilled with what the server reported, if it did), "It can reason (thinking)", and folded
  compatibility settings as JSON. The panel says that Box Turtle uses Pi's defaults (128,000 / 16,384) unless you
  set them, and never guesses from a model's name. **Remove this server** names what still uses it instead of
  removing it.
- **Check** (each model; #44 part 3): a short-lived turtle runs Pi once against the model, through the same proxy
  and settings as a real turtle, and asks it to read a file with a tool and repeat what it says. The table's
  **With Pi** column: Not checked, Checking…, Works, Doesn't work. Under the model, the four steps with ✓ / ✗ / –
  (reaches the server and the model; streams its answer; calls a tool the way Pi expects; uses the tool's result),
  the first failed step's reason in words, and when it was checked. One check at a time (Check is off while one
  runs); a check that couldn't start (no free slot) says so and keeps the last result. New model settings clear the
  result. The panel says it uses a turtle slot for up to 3 minutes and a little of a hosted service's quota, and that
  it tests whether Pi can work with the model, not how good the model is. Model lists elsewhere mark a model that
  failed its check ("failed Check model"); it can still be chosen.
- **Extensions** (#82, ADR 0034 §4): a card per installed connected service, under Model servers: its name, id and
  release, description, status, worker (Running, Starting, Not running, Failed, or Stopped when disabled), the
  profiles granted it, the turtles using it now, its triggers (each with the workflows using it, "(off)" when that
  trigger is off, or "no workflow uses it"), a folded **Permissions and what they allow** (each
  permission with its actions: reads or changes things, asks you each time), and a folded **Update** saying it is a
  command on this computer (an update that gives turtles more asks for approval there). **Enable** / **Disable** and
  **Remove…**. Status: Connected (enabled, worker running), Checking (starting), Action required (enabled, worker not
  running), Error (worker failed, or its files can't be read; says how to restart it and where its log is) and
  **Disabled** (turned off: turtles can't use it and automatic runs that need it are skipped). Search finds a card by
  its name, id or permissions. Installing is a host command, so services never appear in Add more connections.
- **Remove…** (a dialog, from a card or from Settings → Tools): says what happens (disabled, files deleted, access
  taken from the named profiles, so installing it again grants nothing until approved again). For a connected service:
  **Keep** its data and credentials on this computer (the default; installing it again picks them up) or **Forget**
  them. Cancel and Escape return focus to Remove…; after removing, focus goes to the page heading.
- The ChatGPT card's **Used by** counts what uses ChatGPT: the default, profiles, turtles.
- **Add more connections** and the catalog list only connections Box Turtle supports. No placeholders for services it
  doesn't support.
- **Status words**, the same everywhere (and on Overview): Connected (green), Not set up (grey), Action required
  (amber), Error (red), Checking, and Disabled (grey, a pause icon) for an extension turned off. Always text plus an
  icon, never colour alone.
- Secrets are never shown.

### Activity
- **Needs you** block on top (same rule as Overview).
- History in plain language with time and kind; filters: All, Turtles, Workflows, Connections, System.
- An event about a pull request (a run waiting for your approval, merged, or not merged) has a **Pull request #N ↗**
  link that opens it on GitHub in a new tab. The same rows appear in Overview's recent activity.
- An event about a turtle that still exists links to its page as **View <turtle name>**.
- An event that still needs you ends in a **Needs you: open it →** link that leads to where you deal with it: the
  run page for an approval, a question or a paused run; the turtle for a task outside a run; the workflow's Triggers
  tab; Connections for a sign-in or a failed backup. Once it is dealt with the link goes and the event stays in the
  history as an ordinary row; only the newest such event about a thing can show it. The **Needs you** filter lists
  only what still needs you. The same rows appear in Overview's recent activity.
- **Export diagnostics** saves detailed logs (secrets removed, kept 30 days on this computer) as a file. Nothing is
  sent anywhere automatically. No live view of turtles' conversations.

### Settings
- **Resources: Automatic.** Memory for turtles in use of the budget, disk free, how many turtles can run at once,
  the fixed 30-minute idle stop, and what happens when full (queue). When launches waited for a slot while memory had
  room, say how many more would fit and the command to allow them.
- **Manual limits (advanced):** memory kept for the desktop, largest turtle, shared file limits; out-of-range values
  are corrected with an explanation; "Back to automatic".
- **Backups** (#14): Off/On/Needs attention; **Back up automatically** (daily if changed; disabled until the
  repository is ready, then on by default; turning it off is remembered until the backup app is disconnected); repository and last backup; the last failure, when and why; **Back up now**, **Restore…** (choose a
  version, Show what would change, then Restore this version: the button stays off until the shown preview matches
  the choices), **Undo last restore**. The card shows at once what central command last knew; the repository
  check with GitHub (a few seconds) updates it. Before the first check it says Checking… and its controls wait.
  The review lists **Model servers** (Added, with how many models and "without
  a key"; or how many models changed), and the default model and turtles' own models under Settings.
- **Default model** (#44): the model for every turtle whose profile and turtle have no model of their own. One
  list (ChatGPT, or a model on a model server), **Save**, and a line saying it applies from each turtle's next task.
  Starts as ChatGPT, automatic.
- **Tools** (#82, ADR 0034 §4): the installed guest tools (they run inside a turtle and reach nothing on this
  computer): name, id, release, description, the profiles that use them, the turtles that have them, what they can
  do, status Enabled or Disabled, **Enable** / **Disable** and **Remove…**. Disabled: new turtles don't get it; a
  turtle that already has it keeps it until it stops. A folded **Install or update a tool** gives the host command
  (installing never goes through the dashboard; a new tool starts disabled; `./onboard.sh` installs Box Turtle's own).
- **Dashboard access**, **About this installation** (versions, self-test, diagnostics).

## Tasks and hand-offs
- Work reaches a turtle as a **task**: from you (**Assign a task** on a turtle) or from another turtle in the same
  workflow (a hand-off). A task carries what the turtle needs to move forward: what to do, a note, and references
  to shared files, pull requests or links.
- **Delivery starts the turtle** (owner, 2026-12-10). A stopped turtle is started with the task and its context as
  its first message, in a fresh conversation. If there isn't enough memory or a free slot right then, the turtle
  goes into the **resource queue** and starts as soon as resources free up. Nothing is dropped.
- A running turtle takes the task next; the turtle page shows "Waiting tasks: N" with who sent each one.
- Task states as above (Idle, Working, Waiting for you, Done, Failed); a queued start shows Turtle: Queued with the
  reason ("waiting for memory").
- Hand-offs are allowed only within a workflow and are recorded in Activity.

## First run
1. `./onboard.sh` finishes and prints the dashboard address. The first visit signs the browser in (app-url).
   **Setup pop-up (owner, 2026-12-11):** while ChatGPT or GitHub isn't set up (or needs attention), a modal
   "Finish setting up Box Turtle" opens on any page except Connections: "Turtles can't work until these steps are
   done", then ChatGPT (required), GitHub (required) and merging (strongly recommended), each Done or To do, with
   **Go to Connections** (focused) and **Later** (hides it for this browser session; it returns on the next visit).
2. **Overview** shows a **Get started** checklist instead of empty panels: this computer is ready (done), connect
   ChatGPT, connect GitHub, start your first turtle. Each item has one button. The list stays until done
   or hidden.
3. **Setup flow** (Back/Next, can be left at any step):
   1. **Welcome:** what a turtle is, in two sentences; the checks onboarding already passed.
   2. **ChatGPT:** why, then four numbered steps with the sign-in terminal shown in the page; "Connected" when done.
   3. **GitHub (required, owner 2026-12-10):** why (turtles keep and share their work in your repositories), what it
      allows, and that merging stays the user's decision; numbered setup steps. No skip: **Next** stays unavailable
      until GitHub is connected (as for ChatGPT in step 2).
   4. **First turtle:** pick an example (**Planner**, **Developer**, **Tester**) or a blank profile; name and role are
      pre-filled and editable; everything else uses safe defaults.
   5. **Start:** what happens next (workspace kept, stops after 30 minutes idle, `/quit`), then **Start and open
      terminal**, which lands on the turtle's detail page with the terminal open.
4. Empty states elsewhere explain the concept and offer the next action (Turtles: "See example profiles";
   Activity: "What your turtles do will appear here").

## From today's dashboard
| Today | Becomes |
|---|---|
| Profiles tab | Turtles → Profiles, profile editor |
| Turtles tab (running microVMs) | Turtles → Turtles, turtle detail, Overview |
| Jobs & history | Activity (history), turtle detail (task) |
| Terminal tab | Terminal inside turtle detail (plus full window) |
| Sign-in tab | Connections |
| Slots/memory line | Menu footer, Settings → Resources |

## Open questions for review
- Example profiles: is Planner / Developer / Tester the right first set?
- How the notification is delivered: the browser (only while a dashboard tab is open) or the host desktop (works
  with the browser closed, needs a narrow new supervisor request). Proposed: both, decided in #9.
- "Assign a task": a short text box on the turtle (non-conversational) in addition to the terminal, as #8 proposes?
