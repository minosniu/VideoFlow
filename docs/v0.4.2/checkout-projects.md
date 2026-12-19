# Checkout project layout

Local production projects live in the same VideoFlow checkout at `projects/<projectId>/`. The outer root `.gitignore` contains `/projects/`. This note uses temporary repositories only. It does not migrate existing data, change roles, or create a real `V1`.

## Layout

```text
<VideoFlow checkout>/
  .gitignore                 # contains /projects/
  projects/
    <projectId>/             # inner Git/LFS repository
$VIDEOFLOW_HOME              # ledger, locks, reservations; outside the checkout
```

Each inner project keeps its own Git and Git LFS repository. The outer checkout does not stage or upload `projects/` during ordinary `git add`.

## Same checkout from different workdirs

Each task workdir is different. Resolve the project from one absolute checkout path, not from the task workdir:

```sh
CHECKOUT=/absolute/path/to/VideoFlow
export OPENMONTAGE_PROJECTS_DIR="$CHECKOUT/projects"
# project repo: $CHECKOUT/projects/<projectId>
# VIDEOFLOW_HOME must stay outside $CHECKOUT
```

From any workdir, those absolute paths name the same inner project and the same outer ledger.

## Rerun

```sh
export PATH="$PWD/../p0-0/tools/git-lfs-3.8.1:$PATH"
export OPENMONTAGE_DIR="$PWD/../p0-0/OpenMontage"
npm test
```

`test/checkout-projects.test.ts` proves:

- the outer root `.gitignore` contains `/projects/`
- ordinary outer staging does not include the inner project
- the inner project can commit in its own Git repository
- the ledger stays outside the inner project
- two different workdirs resolve the same absolute checkout project path
