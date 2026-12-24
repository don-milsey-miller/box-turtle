# Backups

Box Turtle can back up what you built (profiles, turtles, workflows and settings) to a private GitHub repository
you own. It is optional: nothing is uploaded until you set up a backup repository. Once you have, backups run
automatically; you can turn them off in Settings.

## What is backed up
| Included | Never included |
|---|---|
| Profiles, with their files (in the [profile format](profile-format.md)) | Sign-ins, tokens, keys, GitHub App settings |
| Turtles: names and which profile they use | Turtles' workspaces (`/work`) and Pi sessions |
| Workflows, with their triggers' settings (a service trigger: its service, type, filters and goal; a project trigger: its repository, milestone or label and goal; a restored trigger comes back turned off) | Task, run and message history; Activity; triggers' state, a service's events and the line of automatic runs |
| Settings: notifications, manual resource limits | Shared files, VM images, caches |
| Model servers: name, address, streams at once, models and their settings, whether it had an API key; the default model; turtles' own model choices | Model servers' API keys; Check model results |

This is a backup of what you set up in Box Turtle, not of your computer. To keep workspaces and history as well,
back up `~/.local/share/box-turtle/` on this computer with your usual backup tool.

The files are readable JSON, not encrypted: anyone who can read the repository can read your profiles. Keep it
private. A backup is at most 20 MB.

## Set up (once)
On the dashboard, **Connections**, GitHub card, **Backups** → **Set up** (it opens a side panel):
1. **Make a private repository** (the button opens GitHub with a name and *Private* filled in). Use it for backups
   only.
2. **Set up the backup app**: GitHub opens with the app's settings filled in (access to code only, no webhooks).
   Choose **Create GitHub App**. Its key is stored on this computer only.
3. **Install it** on **only** that repository: choose *Only select repositories* and select just the backup
   repository.

Backups shows **Connected** when Box Turtle has checked the repository, and automatic backups turn on (the first one
runs within the hour). Before every backup and every restore it
checks again, and refuses if any check fails:
- the backup app is installed on exactly one repository;
- that repository is private;
- it belongs to the same GitHub account turtles use;
- the turtle app is not installed on it, so no turtle can ever be given your backups (a profile that lists it is
  refused).

This is a third GitHub App, separate from the turtle app and the merging app. Its tokens never leave this computer.

## Back up
**Settings → Backups**: **Back up automatically** is on once the repository is ready. Box Turtle then backs up
once a day if something changed. **Back up now** backs up at once. Untick it to stop automatic backups; Box Turtle
remembers that until you disconnect the backup app. Each backup is one commit in the repository, so every earlier version is kept.

Before anything is uploaded, Box Turtle scans the backup for secrets (keys, GitHub and GitLab tokens, and this computer's own sign-ins and tokens).
If it finds one, nothing is uploaded and the message names the file, for example `profiles/developer.json`. Remove
the secret from that profile (usually an input file or the instructions) and back up again.

A failed backup shows in Settings (when it failed and why) and in Activity. The first failure after a success notifies you.

## Restore
**Settings → Backups → Restore…**:
1. Choose a version (newest first).
2. **Show what would change**: Box Turtle reads that version, checks that every file is complete and unchanged,
   checks every item the same way an import does, and lists what would be added, replaced or left unchanged,
   including each profile's GitHub repositories and access.
3. **Restore this version**. Restoring approves the GitHub access it listed, and any GitLab projects, for this
   computer's GitLab address.

A backup whose profiles name GitLab projects is written as backup version 2 (profiles in
[profile format](profile-format.md) version 4); other backups stay version 1. Box Turtle reads both.

What restore does and doesn't do:
- Profiles and workflows with the same identity are replaced; new ones are added. Ones that aren't in the backup
  are kept, unless you tick **Also remove profiles and workflows that aren't in this backup** (a profile a turtle
  uses is always kept).
- It never deletes a turtle or a workspace. Restored turtles get a fresh, empty workspace when they first start.
- Model servers are matched by name. One this computer doesn't have is added, **without its API key** (a backup
  never holds keys): the review says which ones had a key, and the Connections page asks you to enter it again.
  Models and their settings are restored onto servers you already have; nothing is removed from them. Undo last
  restore doesn't remove a server it added.
- Nothing starts by itself: no turtle, task or workflow run.
- It is refused while a turtle runs or a workflow run is in progress. Stop them first.
- It is all or nothing: if anything in the backup is invalid, nothing changes.
- **Undo last restore** (in Settings) puts back what the last restore replaced. Turtles it added stay.

### On a new computer
1. Install Box Turtle (`./onboard.sh`) and sign in to ChatGPT. Sign-ins are never in a backup.
2. Connections → GitHub → Backups: set up the backup app again and install it on your **existing** backup
   repository.
3. Settings → Backups → Restore….
4. Enter the API key of each model server that had one (Connections → Model servers: it says **Enter its API key**).
5. Connect GitHub and set up merging again (Connections). Profiles keep their repository lists. Choose **Lock main**
   again for each repository: GitHub's rule still names the old merging app, and locking again switches it to the
   new one.

## Turn off or disconnect
- Untick **Back up automatically**: no more uploads. Your backups stay in the repository.
- **Disconnect** in the Backups panel (Connections → GitHub → Backups → Manage): Box Turtle forgets the backup app's key on this computer (and your
  on/off choice: when you set up a backup repository again, automatic backups are on again). Delete the
  app on GitHub (Settings → Developer settings → GitHub Apps) and the repository yourself if you no longer want them.

## If the repository became public
Backups stop at once (the private check fails). What was already pushed may have been seen: make the repository
private again, or delete it and start a new one. If it held anything sensitive in a profile, change that.
