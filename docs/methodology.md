# Methodology

How to design a turtle profile, step by step. A profile is the reusable definition you launch turtles from (see
[architecture.md](architecture.md)). You can do this yourself in the dashboard; an AI coding agent can
optionally help (see [AGENTS.md](../AGENTS.md)).

> Status: draft.

## 1. Define the job
One sentence: what the turtle does, and what "done" looks like. If it needs two jobs, make two profiles.

## 2. Define inputs and outputs
What it receives (task, input files in `/work/inputs`, repositories, files shared by other turtles in its workflow)
and what it produces. Work stays in the turtle's workspace (`/work`) between runs; files meant for other turtles
are published with `bt-artifact`. Repository work goes on a branch and is proposed as a pull request; merging is yours to
approve.

## 3. Choose the access it needs
Start from nothing and add only what the job needs:
- **Model:** every turtle uses the connected ChatGPT subscription.
- **Repositories:** list each one and choose read or write. Read is enough for review or planning.
- **Memory:** the default unless the job is known to need more.

## 4. Write the instructions
- **Role prompt:** who the turtle is and how it works. It is added to Pi's own system prompt, so Pi keeps its
  built-in tool instructions.
- **`AGENTS.md`:** project rules and where to find information. Each assignment starts with fresh context, so
  say where things live instead of relying on the turtle remembering earlier work.
- **Input files:** reference material the turtle needs at the start.
- Say when the turtle should stop and ask for help: missing access, a needed approval, or a blocker it can't
  solve after a few attempts.

## 5. Test
Start a turtle from the profile with a small, representative task. Check that it:
- does the job and produces the expected output;
- stays within its role and the access you granted;
- asks for help when it should, rather than guessing.

## 6. Document
Write the role, responsibilities and where to find information clearly enough that someone else understands the
profile. Export it to share it; the file format is [profile-format.md](profile-format.md).
