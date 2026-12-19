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

Each Multica role gets its own task checkout. Those task checkouts are different paths. Producer and Archivist must share one fixed absolute VideoFlow checkout. They must not each use their own task checkout as `CHECKOUT`.

Run `$CHECKOUT/dist/cli.js`, or set `VF_BIN=$CHECKOUT/dist/cli.js`. Never run a task checkout's `vf`: the home guard checks against the checkout that the running `vf` belongs to.

Resolve the project from that one absolute checkout path, not from the task workdir:

```sh
CHECKOUT=/absolute/path/to/the-shared-VideoFlow-checkout
export VF_BIN="$CHECKOUT/dist/cli.js"
export OPENMONTAGE_PROJECTS_DIR="$CHECKOUT/projects"
# run: node "$VF_BIN" ...
# project repo: $CHECKOUT/projects/<projectId>
# VIDEOFLOW_HOME must stay outside $CHECKOUT
```

From any workdir, those absolute paths name the same inner project and the same outer ledger. `vf` refuses a `VIDEOFLOW_HOME` inside the checkout before it writes a ledger, including a missing path and a symlink that resolves inside the checkout.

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
- a home inside the checkout is refused before any ledger write, including a missing path and a symlink
- a legal external home is allowed
