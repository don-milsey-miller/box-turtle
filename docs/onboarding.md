# Onboarding: setting up Box Turtle

One command sets up Box Turtle on a Linux computer. It is safe to run again: each step skips what is already
done, and re-running it is also how you update.

## Before you start
- **Rocky Linux 10** (or another RHEL 10-compatible distribution), SELinux enforcing, installed directly on the
  computer (not inside a virtual machine).
- **Hardware virtualization** turned on in the firmware settings (Intel VT-x or AMD-V), so `/dev/kvm` exists.
- 8 GB RAM, a 64-bit x86-64-v3 CPU, **60 GB free disk** (a running turtle's workspace can grow to 10 GB).
- An account with `sudo`, used **once** for the system step.
- A ChatGPT subscription for the model, and a GitHub account or your own GitLab Community Edition server (19.7 or newer).

## Set up
```bash
sudo dnf install -y git
git clone https://github.com/don-milsey-miller/box-turtle.git
cd box-turtle
./onboard.sh
```
Run it as your normal user, not with `sudo`. It asks for your password once if the system step is needed.

## What `onboard.sh` does
| Step | What happens | Root? |
|---|---|---|
| 1. Check | Operating system, CPU, KVM, memory, disk, SELinux, cgroups v2, systemd user session, firewalld, NetworkManager, Podman user IDs. Stops on any failure with what to fix | No |
| 2. System step | Only if something is missing: runs [`host/setup-host.sh`](../host/setup-host.sh) with `sudo`. It installs Podman and disk tools, creates the network devices turtles use (one per turtle that can run at once), and sets firewall rules so turtles reach the internet but not this computer or your local network. Read the script first if you like: it lists every change | **Yes, once** |
| 3. Downloads | Firecracker and the guest Linux kernel, pinned versions, checked against SHA-256 checksums | No |
| 4. Images | Builds the central command image and the base turtle image with Podman and turns each into a read-only VM disk. Skipped when unchanged | No |
| 5. Service | Installs the host supervisor as a systemd user service (`bt-supervisor`), starts it, and waits for the dashboard | No |
| 6. Sign-in | Checks whether the model sign-in is stored. If not, it prints the dashboard address and tells you to sign in there | No |
| 7. Self-test | Starts a turtle with a one-line task. Checks that the model answers, the turtle reaches the internet, and it cannot reach this computer or your local network | No |

## First visit to the dashboard
1. Open the address in `~/.local/share/box-turtle/mgmt/app-url` in your browser **once**. It signs that browser in
   to the dashboard (a cookie). Keep the address private: anyone with it, on this computer, can use the dashboard.
2. Afterwards use `http://127.0.0.1:8770`. The dashboard is only reachable from this computer.
3. **Connect ChatGPT** on the **Connections** page: choose **Sign in**. A terminal with Pi opens: type `/login`,
   choose **OpenAI (ChatGPT subscription)**, open the address it shows and sign in. Your browser ends on a page that
   doesn't load (`http://127.0.0.1:1455/…`): that's expected. Copy that whole address, paste it into the terminal,
   then type `/quit`. The dashboard takes you back to Connections and says whether the sign-in was saved. The
   sign-in is stored on this computer, never in central command.
4. **Connect GitHub or GitLab** (one of the two is required). For GitLab see [below](#connecting-gitlab). For GitHub, on the same page: on the GitHub card, **Turtle access** → **Set up**, then **Connect GitHub**. GitHub opens with the Box Turtle app's
   settings filled in; choose **Create GitHub App**. Back in Box Turtle, choose **Install the app on GitHub** and pick
   the repositories turtles may use (**Only select repositories** sets a hard limit). The app's key goes to this
   computer only. (Command-line alternative: `python3 -I ~/.local/share/box-turtle/host/bt-github.py setup --app-id
   <ID> --key <file>.pem` for an app you created yourself.)
5. **Approved merges** (strongly recommended), on the same GitHub card: a second GitHub App that only merges what you
   approve, so turtles can never merge into main themselves. Choose **Set up**, then **Set up merging**, then **Create GitHub App**,
   then install it on the same repositories. Then, for each repository a profile can write to, choose **Lock main**
   in the profile editor. (Command line: `bt-github.py setup-merger --app-id <ID> --key <file>.pem`.)
6. Run `./onboard.sh` again to run the self-test.
   **Your own model server** (optional, instead of or as well as ChatGPT): see [below](#using-your-own-model-server).
7. **Backups** (optional): on the GitHub card, **Backups** → **Set up**. See [backup.md](backup.md).

Box Turtle only warns about a code host you use: with GitLab only, you see no GitHub warnings, and the other way
round.

## Connecting GitLab
Box Turtle works with one self-managed GitLab Community Edition server, version 19.7 or newer (ADR 0045). GitLab.com
and the paid editions aren't supported.

1. In GitLab, as a person who is **Owner of the group** your turtles will work in (or Maintainer of each project),
   make a personal access token with the **api** scope. Give it at least a few days; Box Turtle renews it before it
   runs out. Don't use an administrator's token unless you must: a copy of the setup token can do anything its user
   can.
2. In Box Turtle, **Connections** → **GitLab** → **Set up GitLab**. Enter the server's address (its `external_url`,
   `https://` only), the setup token and, if the server's certificate comes from your own CA, that CA's certificate.
   If this computer can't find the server by name, enter its IP in **Connect to IP**; the certificate is still checked
   for the name, never skipped.
3. Give a profile GitLab projects (`gitlab:group/project` in its file) and approve them. Box Turtle then makes two
   project access tokens on each project, a turtle token (Developer) and a merging token (Maintainer), and revokes
   them when no profile uses the project. It renews every token when 7 days or fewer are left.

No GitLab token ever goes into a turtle: turtles reach GitLab through this computer, which adds the project's
token and allows only the projects and the access their profile has. A turtle's projects are cloned into `/work`, and
it uses git and `glab` as usual: it can push branches, open and update merge requests and comment on issues, but
can't approve or merge, and can't push to main where main is protected in GitLab (the default; a guard in the turtle
blocks it too). Workflow steps hand off GitLab work as they do GitHub work, and the run waits for your **Approve and
merge**, which merges the exact tested commit with the merging token.

**Lock main on GitLab before you approve.** Box Turtle merges on GitLab only while main is *locked*: every
protected-branch rule covering main (wildcards such as `*` included) lets no one push and only Maintainers merge, force
push is off, the merging token is a Maintainer and the turtle token isn't. It checks this again right before each
merge and refuses if it doesn't hold or can't be checked. Choosing read and write for a GitLab project in the profile
editor shows whether main is locked, with **Lock main** to set it; the import review and the profile editor say so
when they grant write access, and an approval waiting on an unlocked main has its own **Lock main** button. A rule Box Turtle didn't make that lets more people
push or merge is named, and you change it in GitLab (Settings → Repository → Protected branches).

GitLab's own Maintainers and Owners can still merge in GitLab's pages, which Box Turtle can't prevent on the Community
Edition. When one of them merges a run's merge request at the tested commit, the run ends as done, recorded as merged
outside your approval, and Box Turtle merges nothing; merged at another commit, the run keeps waiting for you to check
main and reject it. GitLab approvals mean nothing to Box Turtle: any member, turtles' tokens included, can give one on
GitLab Free, so only your **Approve and merge** counts.

Workflow triggers work on GitLab projects too: a new issue, a label added, or a project (a milestone's or a label's
issues in order). On GitLab only members with at least the Developer role start runs, and a project's order comes
from a `Blocked by: #12, #15` line in each issue's description; see
[Running a backlog](projects.md#on-gitlab). Backups can go to a private GitLab project instead of GitHub
([backup.md](backup.md#on-gitlab)).

**Limits on GitLab.** Tested end to end on Community Edition 19.7.0, the minimum version.
- One run works on one provider: a run can't hand GitLab work to a GitHub step, or the other way round. GitHub and
  GitLab runs side by side are fine.
- Triggers check GitLab every minute or so; Box Turtle doesn't use webhooks.
- A project trigger can use a project milestone or a label, not a group milestone.
- GitLab's own Maintainers and Owners can still merge in GitLab, where GitHub lets Box Turtle's merging app be the
  only one allowed past the lock.
- The Backups row on Connections sits in the GitHub card even when backups go to GitLab; its line names the project.
- A token Box Turtle made that is revoked in GitLab isn't replaced by itself (the revoke may be on purpose):
  Connections marks the project within an hour, and **Make tokens again** makes a new one.

Changing the GitLab address makes Box Turtle revoke the tokens it made on the old server and forget every token, and
each profile's GitLab projects need your approval again. **Disconnect** revokes the tokens Box Turtle made.

## Using your own model server
Turtles can use models from an OpenAI-compatible server: Ollama, vLLM, llama.cpp's `llama-server`, or a hosted
service. The model must support tool calls: Pi works by calling tools.
1. **Connections** → **Model servers** → **Add a model server**. Give it a name and its address, for example
   `http://127.0.0.1:11434` for Ollama on this computer, `http://192.168.1.50:8000` for vLLM on your network, or a
   hosted service's `https://…/v1` address. Add an API key if the server needs one. **Streams at once** is how many
   model calls it gets together (1 suits a server on this computer).
2. **Save**. Box Turtle asks the server for its models (**Refresh models** asks again). If a server doesn't list
   them, **Add a model id** exactly as the server names it, for example `qwen2.5-coder:7b`.
3. Under a model's **Settings**, set its real context window and maximum output if you know them. Otherwise Pi's
   defaults are used (128,000 and 16,384 tokens), which a small local model may not handle.
4. **Check** a model before you rely on it: a short-lived turtle asks it to read a file with a tool and repeat what
   it says. **Works** means Pi can work with it (streaming and tool calls); **Doesn't work** says which step failed
   and why. It doesn't measure how good the model is at coding.
5. Choose where to use it: **Settings** → **Default model** for every turtle, a profile's **Model** (Advanced
   options) for that profile's turtles, or **Change model** on one turtle's page. A change applies from the next task.

The host makes the calls, so a server on this computer or your network works even though turtles can't reach those
addresses themselves. The key stays on this computer.

## Options
| Option | Use |
|---|---|
| `--slots N` | Network slots: the most turtles that can run at once. Default: as many 512 MB turtles as this computer's memory allows (8 on an 8 GB computer), at least 4 and at most 16. Memory admission still decides each launch. Changing it runs the system step again (asks for your password once) |
| `--rebuild` | Rebuild both images even if their sources haven't changed |
| `--no-self-test` | Skip the self-test |
| `--remove` | Stop and remove the service, its runtime files and the system network setup. Your profiles, history and sign-ins are kept |
| `--remove --purge` | Also delete Box Turtle's data, stored sign-ins and its Podman images (asks first). Your GitHub Apps stay on GitHub: delete them there if you no longer want them |

## Where things live
| Path | Contents |
|---|---|
| `~/.local/share/box-turtle/` | Everything Box Turtle runs: `host/` (supervisor), `runtime/` (Firecracker, kernel), `mgmt/` (central command disks, dashboard address), `turtles/` (turtle images) |
| `~/.local/share/box-turtle/mgmt/data.ext4` | Profiles, history and the launch queue. Back it up if you want to keep them |
| `~/.local/share/box-turtle/instances/` | Each turtle's durable workspace (`work.ext4`, 10 GB reserved, sparse) |
| `~/.local/share/box-turtle/artifacts/` | Files turtles shared with their group |
| `~/.local/share/box-turtle/limits.json`, `capacity.json` | Adjusted limits; daily peaks and refused launches |
| `~/.config/box-turtle/credentials/` | Model sign-in, model servers and their keys (`inference.json`), the GitHub App keys, and the GitLab address, setup token and project tokens (`gitlab.json`) (only readable by you) |
| `~/.config/systemd/user/bt-supervisor.service` | The service |

Problems: see [troubleshooting.md](troubleshooting.md).
