# Troubleshooting

Start with the supervisor's log:
```bash
systemctl --user status bt-supervisor
journalctl --user-unit bt-supervisor -n 50
```
(`journalctl --user -u …` may find nothing on systems that keep the journal in memory only; `--user-unit` works.)

Central command's own console: `~/.local/share/box-turtle/mgmt/console.log`.

## Onboarding
| Message | Fix |
|---|---|
| `/dev/kvm missing or not usable` | Turn on virtualization (Intel VT-x / AMD-V) in the firmware settings. If `/dev/kvm` exists but isn't usable, check its permissions (`ls -l /dev/kvm`); on Rocky Linux it is normally usable by everyone |
| `running inside a virtual machine` | Box Turtle needs to run directly on the computer. Nested virtualization isn't supported |
| `needs a 64-bit x86-64-v3 CPU` | Rocky Linux 10 itself requires this; the computer is too old |
| `no /etc/subuid entry` | `sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 $USER` |
| `firewalld is not running` / `NetworkManager is not running` | `sudo systemctl enable --now firewalld` (or `NetworkManager`). The network setup uses both |
| `checksum mismatch` | The download was damaged or changed. Run `./onboard.sh` again; if it keeps failing, don't use the file and report it |
| Image build fails | Usually a network problem fetching packages. Run `./onboard.sh` again. Podman's own errors are printed above the message |
| `central command did not come up` | Read the log (above). Common causes: port 8770 in use by another program, or a missing file (run `./onboard.sh` again) |

## GitLab
| Message | Fix |
|---|---|
| `GitLab's certificate for … was refused` | The server's certificate isn't trusted, has the wrong name or has expired. If it comes from your own CA, paste that CA's certificate in **Private CA**. Box Turtle never skips the check |
| `… is older than 19.7` | Upgrade GitLab. Box Turtle supports Community Edition 19.7 or newer |
| `Setup token: this is a project, group or bot token` | Use a personal access token of a person (Owner of the group, or Maintainer of the projects) |
| `Setup token: it needs the api scope` / `it expires on …, too soon` | Make a new personal access token with the **api** scope and a few days or more left |
| `GitLab answered with a redirect` | Enter the address GitLab itself uses (its `external_url`), not one that forwards to it |
| `Box Turtle couldn't make the tokens for …` | The setup token's user must be Maintainer of that project, or Owner of its group. Fix the membership in GitLab, then **Connections** → **GitLab** → **Manage** → **Make tokens again** |
| `GitLab needs attention: Couldn't rotate …` | A token couldn't be renewed. The old one keeps working until its date. Check the setup token still works (replace it in **Manage**), then wait for the next check or restart the service |
| A profile's GitLab access needs approval again | The GitLab address changed. Open the profile and save it, approving its GitLab projects |
| `… uses GitLab projects, and GitLab isn't connected on this Box Turtle` | Connect GitLab (**Connections** → **GitLab**), then start the turtle again |
| `GitLab refused the merger token (revoked or expired): press Make tokens again` (or the turtle token) | Someone revoked the token in GitLab, or it expired. Box Turtle won't use it, and doesn't make a new one by itself, in case it was revoked on purpose. **Connections** → **GitLab** → **Manage** → **Make tokens again**. For the backup token: **Connections** → **Backups** → **Save again** |
| `Box Turtle has no GitLab tokens for … yet` | Approving the profile makes them; if that failed, **Connections** → **GitLab** → **Manage** shows why. Fix it, then **Make tokens again** |
| A turtle's `git push` or `glab` says `Box Turtle: …` (403) | The proxy refused it: the project isn't in the turtle's profile, the profile is read only, or the action (approve, merge, main) is never allowed for turtles. Change the profile if the turtle should have it, then restart the turtle |
| `main isn't locked on GitLab (…)` when approving | Open the turtle's profile, keep read and write for the project, and press **Lock main**; then approve again. The reason says which rule or token stops it |
| `Box Turtle couldn't verify that main is locked` | GitLab didn't answer, or the merging token was revoked. Check **Connections** → **GitLab**; Box Turtle never merges on GitLab without checking the lock |
| `GitLab refused the token (401): it's revoked, expired or mistyped` on **Lock main** or when approving | A token Box Turtle made was revoked in GitLab. Box Turtle won't merge without it. **Make tokens again** doesn't replace it yet. **Connections** → **GitLab** → **Disconnect** (it revokes the rest), connect again, then open each profile that uses GitLab and approve it, so Box Turtle makes new tokens |
| **Lock main** says a protected-branch rule `'*'` (or another) lets others push or merge | That rule isn't Box Turtle's, so it leaves it alone. Change or remove it in GitLab (Settings → Repository → Protected branches), then **Lock main** again |
| `GitLab won't merge !N yet: its pipeline must pass first` (or conflicts, or must be rebased) | GitLab's own rules. Wait for the pipeline, or **Send back** so the turtle fixes the branch; Approve merges only the tested commit |
| A GitLab run ended as "Merged outside Box Turtle's approval" | Someone merged its merge request in GitLab at the tested commit. Nothing more was merged. GitLab Maintainers can do this; Box Turtle can't stop it on the Community Edition |
| A GitLab trigger won't turn on: `Box Turtle has no turtle token for …` or `GitLab refused access …` | Triggers read the project with its turtle token. Approve a profile that uses the project, check **Connections** → **GitLab**, then turn the trigger on again |
| A GitLab project won't turn on: `has no milestone #3` | Use the number in the project milestone's address (…/-/milestones/3). A group milestone can't be used; choose the project's issues by a label instead |
| A GitLab issue didn't start a run: `is a Reporter on …; only Developer or above start runs` (or Guest, Planner), or `isn't a member of … with at least the Developer role` | Only members with the Developer role or above start runs (opening the issue, or adding the label). Give the person that role in GitLab, or have a Developer add the label |
| A GitLab issue didn't start: `opened by an app` / `added by an app` | Bots never start runs, Box Turtle's own tokens included. A person opens the issue or adds the label |
| A GitLab project's issue is **Can't tell**: `can't read the Blocked by line` | Write the line exactly as `Blocked by: #12, #15` (or `group/project#12`), with nothing else on it. Box Turtle reads the issue again within a minute |
| A GitLab project's issue is blocked: `#77 doesn't exist` | The `Blocked by:` line names an issue number the project doesn't have. Fix the number |
| A GitLab project's issue is blocked: `#12 was moved to another project` (or `marked a duplicate`) | GitLab moved or closed its blocker as a duplicate, so it isn't done. Edit the `Blocked by:` line to name the issue that does the work |

## Dashboard
| Problem | Fix |
|---|---|
| Page says "management VM is starting" | Wait a few seconds and reload |
| A bar says "Box Turtle was updated. This page is the old version." | Finish what you are typing, then press **Reload now**. After an update an open page reloads by itself unless you are typing, have a dialog open, unsaved workflow changes or a terminal open |
| The dashboard looks or behaves as it did before an update | Reload the page (pages opened before this feature existed can't reload themselves) |
| 401 / not signed in to the dashboard | Open the address in `~/.local/share/box-turtle/mgmt/app-url` once in this browser |
| Nothing on `http://127.0.0.1:8770` | `systemctl --user start bt-supervisor`; if it keeps stopping, read the log |

## Turtles
| Problem | Fix |
|---|---|
| Profile shows "queued" | Not enough free slots or memory right now. It starts by itself when another turtle stops. **Cancel** removes it from the queue |
| "launches waited for a slot today; memory allows about N" | More turtles would fit in memory than you have slots: `./onboard.sh --slots N` |
| A turtle's terminal text is small, or doesn't fill the window | A turtle's terminal size is set when it starts (a turtle started by a task or workflow uses 40 × 140, or the size of the last terminal you opened). The browser shows exactly that size and scales the text to fit, so Pi's screen stays correct. Resizing the window changes the text size, not the turtle's terminal |
| Task says **Waiting for you** | The turtle needs something only you can give (its report says what). Open its terminal and answer; if it's stopped, choose **Resume** first |
| Task says **Waiting for you: the model stopped answering** | The model service failed and Pi stopped retrying. For a passing problem (overloaded, rate limited, a server error) Box Turtle already tried again after 2 and 5 minutes. **Continue** tries again in the same conversation (a stopped turtle starts again); typing in its terminal works too. If it says the sign-in was refused: Connections → OpenAI first. A usage limit: wait until it resets. A workflow run keeps running; only that step waits |
| Task says **Interrupted** | The turtle stopped before reporting (you stopped it, it was idle for 30 minutes, it crashed, or Box Turtle or the computer restarted). **Resume** continues the same conversation; **Cancel task** releases the turtle |
| "… is reserved for … until it is done or cancelled" | A turtle works on one task at a time. Wait, cancel the task, or create another turtle from the same profile |
| A turtle stopped on its own | Turtles stop after 30 minutes without terminal activity (an open browser tab doesn't count). Its workspace is kept: start it again. Jobs stop after 4 hours |
| "not enough disk for a 10 GB workspace" or "not enough disk to start this turtle" | A running turtle's workspace may grow to its full size (10 GB), so that much must be free; stopped turtles' workspaces count only what they hold. The message says what holds the disk. Delete finished runs you no longer need (Workflows, a run, Delete run), delete profiles you no longer need (this deletes their workspace), or free disk |
| "less than 2 GB of free disk" | Free disk space; turtles can't start until there is room |
| `npm`/`git` complain about a read-only home | Old turtle image: run `./onboard.sh` (home is now on the workspace) |
| "ChatGPT is not connected" | Connections → ChatGPT subscription → **Sign in** |
| OpenAI card says **Action required** | The stored sign-in stopped working (for example after signing out of all ChatGPT sessions). **Reconnect** |
| During ChatGPT sign-in the browser shows "can't connect" at `127.0.0.1:1455` | Expected: copy that whole address from the browser and paste it into the Pi terminal |
| A model server says **Action required** | It has no models yet, or refreshing its models failed (the card says why). Check the server is running and the address is right (Ollama: `http://127.0.0.1:11434`), then **Fix** → **Refresh models**, or **Add a model id** by hand |
| "the server refused the API key" | Model server → **Manage** → enter the key again. Changing the address asks for the key again on purpose |
| A turtle won't start: "The model connection of … was removed" or "… has no model … any more" | The server or model it was set to use was removed. Choose another on the turtle's page (**Change model**), in its profile, or in Settings → Default model. Box Turtle never switches to another model by itself |
| A model server can't be removed | Something still uses it: the panel says what (the default, a profile, a turtle or a task). Change those first, or wait for the task to end |
| A turtle says **Running: waiting for … (busy)** | Its model server's **Streams at once** are all in use by other turtles; it gets its turn when one finishes (after 10 minutes it fails and is tried again). Raise Streams at once if the server can take more |
| A task waits: "… has no model …" | The server doesn't have the model the task started with (for example it was removed from Ollama). Add it on the server again and **Continue**, or cancel the task and choose another model: a task keeps its model until it ends |
| **Check** says "Reaches the server and the model" failed | The reason says which: the server refused the key (**Manage** → enter it again), the server has no such model (check the id; **Refresh models**), or it can't be reached (is the server running? is the address right?) |
| **Check** says "Streams its answer" failed | The server didn't send the answer as a stream. Pi needs streaming: check the server's settings or version |
| **Check** says "Calls a tool the way Pi expects" failed | The model answered without calling a tool, or its tool call wasn't valid JSON. Use a model made for tool calls (for example a "coder" or "instruct" model with tool support); some servers need tool calling turned on (vLLM: `--enable-auto-tool-choice` with a `--tool-call-parser`; llama.cpp: `--jinja`) |
| **Check** says "Uses the tool's result" failed | The model called the tool but ignored what came back. Usually a model or chat template that handles tool results badly: try another model, or set compatibility settings under the model's **Settings** |
| **Check**: "all turtle slots are in use" | A check needs a free slot for up to 3 minutes. Try again when a turtle has stopped |
| A turtle on a model server waits a long time, then the model "stopped answering" | The server takes one call at a time (**Streams at once**) and other turtles were using it, or it is slow. Raise Streams at once if the server can take more, or use fewer turtles at once |
| A turtle on a local model loops, forgets, or cuts its answers short | The model's context window or maximum output may be smaller than Pi's defaults: set them under the model's **Settings**. Small models often call tools badly; try a larger one |
| A GitHub connection says **Action required** | Usually the app exists but isn't installed: **Fix** opens its panel; **Install on GitHub**, then **I've installed it** |
| A GitHub connection says **Error** | The app, its key or its installation was removed on GitHub. **Fix** → **Disconnect**, then set it up again |
| "this GitHub setup link has expired or was already used" | Each Connect GitHub link works once, for an hour. Start again from Connections |
| Disconnecting | Box Turtle forgets the sign-in or key on this computer. Running turtles keep their current pass (under an hour). A GitHub App stays on GitHub until you delete it there |
| Terminal looks garbled after reconnecting | Press a key; Pi redraws the screen |
| Self-test: "cannot reach the local network" fails | The firewall policy is missing or changed. Run `./onboard.sh` again (it re-applies the system step if needed) |
| Self-test: local network check skipped | Box Turtle found no open port on your router to test against. The rule is still in place; it just couldn't be verified |

## Workflows
| Problem | Fix |
|---|---|
| Run says **Waiting in line** | One of its turtles is busy (a task, another run, or a session you opened). It starts by itself when all are free; the run page says who it waits for |
| A step is **Waiting for you**: "The goal says …, my step says …" | Your goal conflicts with that step's fixed instructions, and turtles ask rather than pick one. Answer it in **Your answer** on the run page or Overview (which to follow), or cancel the run, edit the workflow's step and run it again. **Run…** lists what each step does, so you can spot this before starting |
| Run says **Paused for you** | Read why on the run page: a step failed, a turtle stopped before reporting, work was sent back more often than allowed, or the turtles sent 100 messages. Steps that were already working finish; nothing new starts. **Continue** retries the stopped steps (or allows one more round, or more messages); add a note if it helps. **Cancel run** stops it |
| Steps that should work at the same time take turns | Each working step is a turtle with its own memory. When they need more than this computer has for turtles, they wait for each other (the editor and **Run…** say so). Lower a profile's memory, or use fewer steps side by side |
| Save says "… steps could work at the same time; at most 4" | Make some of them come after others (drag a line, or tick **Comes after**) so no more than 4 can work at once |
| A connection is refused: "That would make a loop" | A step can't come after a step that comes after it. To repeat work, use **send back** (the step's Advanced settings) instead |
| The main menu (Overview, Turtles, …) is gone | While you design a workflow or watch a run, it takes the whole window. **← Workflows** (or **← Its workflow** / **← Runs**) at the top left leads back, and the menu returns |
| A template says "Add the example profiles first" | Templates use the example profiles Planner, Developer and Tester. Turtles → Profiles → **Add examples**, then choose the template again |
| Where did Tools and GitHub access on a step go? | Select the step and open **What this step can do** in its settings; narrowing them is under **Advanced** |
| **Approve and merge** merged some pull requests, not all | Every pull request is checked before any is merged, but GitHub can still refuse one (a branch rule, a conflict). The run keeps waiting and shows which merged: fix the refused one (or send it back), then Approve again; merged ones aren't merged twice |
| Leaving a workflow asks **Save your changes?** | You changed it and haven't saved. **Save**, **Don't save**, or **Stay here**. Moving between its Design, Runs and Triggers tabs doesn't ask |
| "… is reserved by the workflow run …" | A run keeps its turtles until it ends. Wait, cancel the run, or use another turtle from the same profile |
| "hand-off not accepted: …" (in a turtle's terminal) | The turtle gave a commit that isn't on GitHub or not on that branch, a short SHA, a repository it can't use, or a shared file it hasn't published. It reads the reason and tries again |
| A message shows **Not delivered** | The run ended first, the recipient couldn't start, or it stopped three times before taking it. The sender is told in its conversation |
| "… is a step in the workflow …" when deleting a turtle | Remove it from the workflow (or delete the workflow) first |
| **Approve and merge** is greyed out | The pull request changed after it was tested, or there is no open pull request from the branch. **Send back** with a note (for example "open a pull request" or "test the new commit") |
| You merged the pull request on GitHub yourself and the run still waits for your approval | If GitHub merged exactly the tested commit, the gate says so and **Approve** closes the run as done (nothing more is merged). If it merged a commit that wasn't tested, Approve is off: check main yourself, then **Reject** to close the run. Next time use **Approve and merge**, which merges only the tested commit |
| "The merging app isn't set up" / "the merging app isn't installed on …" | Approve and merge uses a second GitHub App so turtles can never merge. Connections → GitHub → **Approved merges** → **Set up**, then install it on that repository |
| Profile editor says **Main isn't locked** | Choose **Lock main** next to the repository (after setting up merging). For a private repository on GitHub Free, GitHub can't lock it; the guard inside each turtle is the only protection |
| You need to change main yourself on a locked repository | You're a repository admin, so GitHub lets you push and merge as usual. To remove the lock: the repository's Settings → Rules on GitHub. A run waiting for your approval may still say the repository is locked for up to 2 minutes; the profile editor shows the change at once |
| "GitHub didn't merge it: …" | GitHub refused: usually a branch rule (a required review or check), a conflict with main, or the app lacking access. Fix it on GitHub, then Approve again, or Send back |
| **Approve and merge** with several pull requests takes a while | Box Turtle merges at most one pull request every 10 seconds, so 3 pull requests take about half a minute. The panel says "Merging…" until it is done. If it says "one merge at a time", another run merged at the same moment: press Approve again |
| Disk use after many runs | Each turtle in a run gets its own workspace (up to 10 GB while it runs, little actually used); they're deleted 7 days after the run ends, and until then they hold only what they use |
| Import says "… is not a field of this format" | The file has a field the [workflow format](workflow-format.md) or [profile format](profile-format.md) doesn't define (often a coding agent adding its own). Remove that field, or ask your agent to follow the format exactly |
| Import says "no profile called …" | A step names a profile that is neither in the file's `profiles` nor one you have. Add the profile to the file, or change the name to one of yours |
| Import says a step's profile "doesn't allow" a repository or tool | A step can only narrow its profile's access. Add the repository or tool to the profile in the file (you'll approve new access when importing), or remove it from the step |
| **Import** stays greyed out | The file asks for GitHub access: tick **I approve this access** in the review. If the review shows an error instead, fix the file and choose it again |
| A trigger shows **Action required** | Box Turtle can't read that repository's issues: the GitHub App isn't installed on it, or GitHub isn't connected. Fix it on Connections → GitHub; the trigger checks again every 15 minutes and recovers by itself |
| A trigger shows **May have missed events** | More happened on GitHub at once than one check reads (for example after this computer was off for a long time). Look at the repository's recent issues, start any missed work with **Run…**, then **Dismiss** |
| A trigger **turned itself off** | It says why: more than 25 automatic runs were waiting (remove some from the line, then turn it on again), or the workflow's turtles can no longer reach the repository (give a step's profile the repository again, or change the trigger) |
| A label was added but nothing started | Labels added by apps (bots, GitHub Actions) never start runs; nor do issues opened by people outside the repository (new-issue triggers). Events from before the trigger was turned on don't count. Box Turtle checks once a minute; Activity says why an event didn't start a run |
| The trigger says the repository has no such label | A label trigger needs the label to exist on GitHub: create it in the repository's labels (the link is on the trigger). Box Turtle checks again every 5 minutes |
| A trigger says a step can't read the repository | That step's turtle has no access to the repository the trigger watches, so each run would stop there to ask for it. Give the step's profile read access to the repository (Turtles, Profiles, Edit); a step that changes code needs write access |
| Branches disappeared after a merge | After **Approve and merge**, Box Turtle deletes the run's branches whose every commit was merged: the merged branch and the ones its steps handed off. A branch with other commits is kept, and the run's result line names it |
| Box Turtle commented on or closed an issue | The run's trigger keeps the issue up to date (on by default). Turn off **Keep the issue up to date** in the trigger to stop it. The label is removed when a run ends; add it again to run again |
| A project trigger won't turn on | It says why: the milestone number doesn't exist (it is the number in the milestone's address on GitHub, …/milestone/3) or the milestone is closed; the label doesn't exist; or Box Turtle can't update issues in that repository (accept the GitHub App's issue permission on GitHub). A repository has one project, and a project's label can't also start a label trigger |
| A project trigger is on but nothing starts | The trigger says why: nothing is ready (every open issue waits for a blocker, or is held after a run that didn't merge), an issue of the project is already in line or running (one at a time), automatic runs are paused, or Activity says it can't put an issue in line (GitHub couldn't be asked, the workflow can't run as it is, the line is full) |
| A project issue's run was **skipped: not ready any more** | When it reached the front of the line, GitHub said it was closed, left the milestone or label, or has a blocker that isn't done. It isn't held: the project is read again and the issue goes in line when it is ready |
| A project issue doesn't run again after its run failed, was cancelled or was rejected | It is held, so failed work doesn't repeat on its own. Fix what went wrong (the issue text, the workflow), then **retry** it: on the workflow's **Triggers** tab, open the project's **Issues** and press **Retry** beside it (under **Needs you**). It runs again when it is ready and nothing else of the project is in line |
| A project issue is held "merged a pull request, but the issue is still open" | The merge happened but Box Turtle couldn't close the issue (Activity says why: "couldn't update issue"). Close it on GitHub as **completed**; what waits for it starts on the next read. Retry only if the work really should run again |
| Issues that wait for a merged issue don't start | They start on the next read after the issue is closed as completed (Box Turtle reads again about 15 seconds after a merge). If the issue is still open, see the row above; if it was closed as not planned, the issues waiting for it stay blocked by design |
| A project trigger says **Too many issues** | The milestone or label holds more than 1,000 issues, more than one read covers, so none of them starts. Use a smaller milestone or label |
| A project's issue isn't counted right after you changed it | GitHub's issue lists can be a minute or two behind. Box Turtle reads every minute, and in full every 15 minutes |
| An automatic run stays **In line** | One automatic run goes at a time: the run in front may be waiting for your approval or paused for you (Workflows → Automatic runs says which). Work you started yourself that is waiting for room goes first. Automatic runs may also be paused |
| An automatic run was **Skipped** | When it reached the front of the line, its issue was closed or deleted, or the label was removed. Label the issue again to queue it again |
| A turtle says its profile's model is on a model server that "isn't set up on this computer" | The profile came from a file or a backup made where that server exists. Add a model server with exactly that name (Connections → Model servers) and the model, or choose another model for the profile. Box Turtle never uses another model instead |
| A model server you run on a cloud GPU host (such as RunPod) is reachable by anyone | Its public address usually has no login of its own: start the server with its own key (vLLM `--api-key`, llama.cpp `--api-key`; Ollama has none, so put a key check in front) and enter that key in Box Turtle. Check that a request without the key is refused: some images ignore a key given only as an environment variable |
| A turtle did the work but its task stays **Working**, or shows **May be finished** | Its model stopped without running `bt-task`; smaller models sometimes say they reported without doing it. Box Turtle reminds it twice by itself (Activity shows each reminder), then shows **May be finished**. Read the turtle's terminal, then choose **Mark done**, **Ask it to report** or **Cancel task**. A workflow step can't be marked done (its hand-off comes from the turtle): ask it, or answer it in **Your answer** or its terminal. A model that keeps skipping it may need the step spelled out in the profile's instructions |
| A model server says **Enter its API key** after a restore | Backups never hold keys. Open the server (Manage) and enter its key again |
| Adding a model server says the name is taken | Files and backups name model servers, so each name is used once (case doesn't matter), and "ChatGPT" is the built-in connection. Choose another name |
| An imported profile is called "… (2)" | You already had a profile with that name but different contents. A file never changes your profiles; compare the two and delete the one you don't want |

## Notifications and diagnostics
| Problem | Fix |
|---|---|
| No notification when a turtle needs me | Settings → Notifications: check it's on. With a dashboard tab open, choose **Allow browser notifications** (or the browser shows nothing and the desktop doesn't either, because the tab counts as open only once allowed). **Send a test notification** shows which path is used |
| "Browser notifications are blocked" | Allow notifications for the dashboard in the browser's site settings, then reload |
| No sound from the browser | Browsers play sounds only after you have clicked somewhere on the page; the desktop notification always can |
| I need to report a problem | Activity → **Export diagnostics** saves one file with passwords and tokens removed. Tick "Include turtle terminal output" only if needed: it may contain what you typed |

## Backups
| Problem | Fix |
|---|---|
| "The backup app isn't set up" | Connections → GitHub → Backups → **Set up**: make a private repository, set up the backup app, install it on that repository only ([backup.md](backup.md)) |
| "…installed on all your repositories" / "…must be installed on exactly one repository" | On GitHub, the backup app's installation settings: *Only select repositories*, just your backup repository |
| "… is not private" | Backups stop until the repository is private again. Make it private on GitHub; if it was public, see [backup.md](backup.md) |
| "the turtle app is installed on …" | Your backup repository is in the turtle app's repositories. Remove it there (Connections → GitHub → Turtle access → Manage → Choose repositories on GitHub) |
| "possible secret in the backup (… in profiles/x.json)" | Nothing was uploaded. Remove the key or token from that profile (its files or instructions), then **Back up now** |
| "… is public" / "… is internal" when choosing a GitLab backup project | Backups go only to a private project: in GitLab, Settings → General → Visibility → Private, then **Save** again |
| "… is not private any more" (GitLab) | Backups stop until the project is private again. Make it private in GitLab; if it was public or internal, see [backup.md](backup.md) |
| "a profile gives turtles access to …, so it can't hold your backups" | Choose a project for backups only, or remove the project from that profile first |
| "the backup token for … is …, below Maintainer" or "GitLab refused the backup token" | Connections → Backups → **Save again**: Box Turtle makes a new backup token |
| Making the backup token fails ("Making the backup token for …") | The setup token's user must be Maintainer of the backup project (or Owner of its group) |
| "no GitLab backup project is set" / "GitLab isn't connected" | Connect GitLab (Connections → GitLab), then choose the backup project again in the Backups panel |
| "the backup is larger than 20 MB" | Profile files make up most of a backup: remove large input files from profiles |
| Restore says "Stop all turtles…" | Stop running turtles and finish or cancel workflow runs, then restore |
| Restore says a file "doesn't match the backup's manifest" | That version was changed or damaged in the repository. Choose another version |
| A profile can't list a repository: "… is your Box Turtle backup repository" | By design: turtles never get access to your backups |

## Extensions
| Problem | Fix |
|---|---|
| A connected service says **Error** or **Action required** on Connections | Its worker failed or isn't running. **Disable**, then **Enable** it to start it again. Its log: `journalctl --user-unit bt-ext-<id>` |
| An extension isn't listed anywhere | It isn't installed. Install it on this computer: `python3 -I ~/.local/share/box-turtle/host/bt-supervisor.py ext install FOLDER`, then enable it (Settings → Tools for a tool, Connections for a service) |
| A profile says "needs <extension>" | The profile grants something this computer doesn't have. Install and enable the extension, or untick the grant in the profile's Extensions |
| A turtle can't use a tool or service its profile grants | Check it is enabled. A grant applies from the turtle's next start; a disabled extension refuses calls at once |
| An automatic run was "Skipped: it needs the extension …" | That extension was disabled or removed when the run reached the front of the line. Enable it; the next event queues a new run |
| A service's trigger **turned itself off** | It says why: the service was turned off or removed (enable or install it, then turn the trigger on again), it no longer has that trigger after an update, or none of the workflow's turtles has the permission it needs any more (grant it in a profile) |
| A service's trigger says **Retrying** | Box Turtle couldn't read the service's events (its outbox). Check the service's card on Connections and its log, `journalctl --user-unit bt-ext-<id>`; reading resumes where it stopped |
| A service's trigger says **May have missed events** | The service dropped events before Box Turtle read them (for example after central command was stopped a long time). Check the service for missed work, then **Dismiss** |
| An automatic run is held "Next in line, but <service> couldn't be asked" | Its worker isn't running or didn't answer whether the event still counts. Fix the service; Box Turtle asks again every minute. **Remove** the run from the line to skip it |
| An automatic run was "Skipped: <service> says the event no longer counts" | The service decided the item was no longer actionable between queuing and the start |
| Saving a profile says a limit "isn't a limit … has" or "should be …" | The extension doesn't have that limit, or it is the wrong kind (a list, a whole number). Fix it in the profile's Extensions |

## Starting over
```bash
./onboard.sh --remove           # keeps profiles, history and sign-ins
./onboard.sh                    # set up again
```
`./onboard.sh --remove --purge` also deletes all data, sign-ins and Box Turtle's Podman images. The GitHub Apps stay on
GitHub until you delete them there (Settings → Developer settings → GitHub Apps). If backups were on, you can restore
your profiles, turtles and workflows after setting up again ([backup.md](backup.md)).
