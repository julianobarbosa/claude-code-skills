//! Integration tests: drive the real binary in scratch git repos (no bun needed).

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// Scratch directory under the system temp dir, removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(tag: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("ship-preflight-{}-{n}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }

    /// A git repo on `main` with one commit (`init.txt`) and no upstream.
    fn repo(tag: &str) -> Self {
        let s = Self::new(tag);
        git(&s.0, &["init", "-q", "-b", "main"]);
        write(&s.0, "init.txt", "init\n");
        git(&s.0, &["add", "init.txt"]);
        commit(&s.0, "init");
        s
    }

    /// Like [`Scratch::repo`], plus a bare remote with `main` pushed and set as upstream.
    fn repo_with_upstream(tag: &str) -> (Self, Self) {
        let r = Self::repo(tag);
        let bare = Self::new(&format!("{tag}-bare"));
        git(&bare.0, &["init", "-q", "--bare", "-b", "main"]);
        git(&r.0, &["remote", "add", "origin", bare.0.to_str().unwrap()]);
        git(&r.0, &["push", "-q", "-u", "origin", "main"]);
        (r, bare)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Isolate a command from the developer's git config and exported git env.
fn isolate(c: &mut Command) -> &mut Command {
    c.env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
}

fn git(dir: &Path, args: &[&str]) {
    let st = isolate(Command::new("git").current_dir(dir).args(args)).status().unwrap();
    assert!(st.success(), "git {args:?} failed");
}

fn commit(dir: &Path, msg: &str) {
    git(
        dir,
        &[
            "-c", "user.name=t", "-c", "user.email=t@example.com",
            "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
            "commit", "-q", "-m", msg,
        ],
    );
}

fn write(dir: &Path, name: &str, body: &str) {
    let p = dir.join(name);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(p, body).unwrap();
}

fn preflight(dir: &Path, extra: &[&str]) -> Output {
    let mut c = Command::new(env!("CARGO_BIN_EXE_ship"));
    isolate(c.current_dir(dir))
        .arg("preflight")
        .args(extra)
        .output()
        .unwrap()
}

fn stdout(o: &Output) -> String {
    String::from_utf8(o.stdout.clone()).unwrap()
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).into_owned()
}

#[test]
fn show_untracked_files_no_config_cannot_hide_new_files() {
    let r = Scratch::repo("hide-untracked");
    git(&r.0, &["config", "status.showUntrackedFiles", "no"]);
    write(&r.0, "new.txt", "n\n");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    let out = stdout(&o);
    assert!(out.contains("untracked=1\n"), "{out}");
    assert!(out.contains("scope_clean=false\n"), "{out}");
    assert!(stderr(&o).contains(">> WARNING: 1 untracked file(s): new.txt"));
}

#[test]
fn clean_and_pushed_prints_zeros_and_no_warnings() {
    let (r, _bare) = Scratch::repo_with_upstream("clean");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        stdout(&o),
        "branch=main\n\
         commits_ahead_of_upstream=0\n\
         staged=0\n\
         unstaged=0\n\
         untracked=0\n\
         scope_clean=true\n\
         review_required=false\n"
    );
    assert_eq!(stderr(&o), "");
}

#[test]
fn two_local_commits_after_upstream_count_as_ahead() {
    let (r, _bare) = Scratch::repo_with_upstream("ahead");
    for n in ["a", "b"] {
        write(&r.0, &format!("{n}.txt"), n);
        git(&r.0, &["add", "."]);
        commit(&r.0, n);
    }
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert!(stdout(&o).contains("commits_ahead_of_upstream=2\n"), "{}", stdout(&o));
    assert!(stdout(&o).contains("scope_clean=true\n"), "{}", stdout(&o));
    assert!(stdout(&o).ends_with("review_required=false\n"), "{}", stdout(&o));
}

#[test]
fn no_upstream_reports_zero_ahead_and_fails_closed_for_missing_target_diff() {
    let r = Scratch::repo("noup");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        stdout(&o),
        "branch=main\n\
         commits_ahead_of_upstream=0\n\
         staged=0\n\
         unstaged=0\n\
         untracked=0\n\
         scope_clean=true\n\
         review_required=true\n\
         review_diff_failed=true\n"
    );
    assert!(stderr(&o).contains("failing closed with review_required=true"), "{}", stderr(&o));
}

#[test]
fn staged_only_is_clean() {
    let (r, _bare) = Scratch::repo_with_upstream("staged");
    write(&r.0, "a.txt", "a");
    write(&r.0, "b.txt", "b");
    git(&r.0, &["add", "a.txt", "b.txt"]);
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        stdout(&o),
        "branch=main\n\
         commits_ahead_of_upstream=0\n\
         staged=2\n\
         unstaged=0\n\
         untracked=0\n\
         scope_clean=true\n\
         review_required=false\n"
    );
    assert_eq!(stderr(&o), "");
}

#[test]
fn mixed_tree_counts_each_and_warns_on_stderr() {
    let (r, _bare) = Scratch::repo_with_upstream("mixed");
    write(&r.0, "staged.txt", "s");
    git(&r.0, &["add", "staged.txt"]);
    write(&r.0, "init.txt", "changed\n"); // tracked, modified, not staged
    write(&r.0, "new.txt", "n");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        stdout(&o),
        "branch=main\n\
         commits_ahead_of_upstream=0\n\
         staged=1\n\
         unstaged=1\n\
         untracked=1\n\
         scope_clean=false\n\
         review_required=false\n"
    );
    assert_eq!(
        stderr(&o),
        ">> WARNING: 1 file(s) changed but not staged: init.txt\n\
         >> WARNING: 1 untracked file(s): new.txt\n\
         >> Confirm these don't belong in this PR before committing (the PR #192 guard).\n"
    );
}

#[test]
fn rename_counts_once_as_staged() {
    let r = Scratch::repo("rename");
    git(&r.0, &["mv", "init.txt", "moved.txt"]);
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert!(stdout(&o).contains("staged=1\nunstaged=0\n"), "{}", stdout(&o));
    assert!(stdout(&o).contains("scope_clean=true\n"), "{}", stdout(&o));
}

#[test]
fn modified_in_both_columns_counts_as_staged_and_unstaged() {
    let r = Scratch::repo("both");
    write(&r.0, "init.txt", "one\n");
    git(&r.0, &["add", "init.txt"]);
    write(&r.0, "init.txt", "two\n");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert!(stdout(&o).contains("staged=1\nunstaged=1\nuntracked=0\nscope_clean=false\n"), "{}", stdout(&o));
}

#[test]
fn ignored_files_are_not_counted() {
    let r = Scratch::repo("ignored");
    std::fs::create_dir_all(r.0.join(".git/info")).unwrap();
    write(&r.0, ".git/info/exclude", "junk.log\n");
    write(&r.0, "junk.log", "x");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert!(stdout(&o).contains("untracked=0\nscope_clean=true\n"), "{}", stdout(&o));
}

// The fixed TS bug: a lone unstaged change is the first (leading-space) porcelain
// line. TS trims it into `M b.txt` and reports staged=1 scope_clean=true.
#[test]
fn lone_unstaged_first_line_is_unstaged_not_staged() {
    let (r, _bare) = Scratch::repo_with_upstream("lead");
    write(&r.0, "b.txt", "v1\n");
    git(&r.0, &["add", "b.txt"]);
    commit(&r.0, "b");
    git(&r.0, &["push", "-q"]);
    write(&r.0, "b.txt", "v2\n");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert_eq!(
        stdout(&o),
        "branch=main\n\
         commits_ahead_of_upstream=0\n\
         staged=0\n\
         unstaged=1\n\
         untracked=0\n\
         scope_clean=false\n\
         review_required=false\n"
    );
    assert_eq!(
        stderr(&o),
        ">> WARNING: 1 file(s) changed but not staged: b.txt\n\
         >> Confirm these don't belong in this PR before committing (the PR #192 guard).\n"
    );
}

#[test]
fn remote_and_target_select_the_comparison_base() {
    let (r, _bare) = Scratch::repo_with_upstream("target-select");
    let upstream_bare = Scratch::new("target-select-upstream");
    git(&upstream_bare.0, &["init", "-q", "--bare", "-b", "release"]);
    git(&r.0, &["remote", "add", "upstream", upstream_bare.0.to_str().unwrap()]);
    // upstream/release is at the initial commit (no infra).
    git(&r.0, &["push", "-q", "upstream", "main:release"]);

    // Advance main (and origin/main) with an infra commit, then check out feat/x from main
    // with a non-infra commit. Relative to origin/main there are no infra changes, while
    // relative to upstream/release the PR carries envs/prod.tfvars.json.
    write(&r.0, "envs/prod.tfvars.json", "{}\n");
    git(&r.0, &["add", "."]);
    commit(&r.0, "infra on main");
    git(&r.0, &["push", "-q", "origin", "main"]);
    git(&r.0, &["checkout", "-q", "-b", "feat/x"]);
    write(&r.0, "README.md", "docs\n");
    git(&r.0, &["add", "."]);
    commit(&r.0, "docs on feat");

    let default_o = preflight(&r.0, &[]);
    assert!(stdout(&default_o).contains("review_required=false\n"), "{}", stdout(&default_o));

    let flags_o = preflight(&r.0, &["--remote", "upstream", "--target", "release"]);
    assert_eq!(flags_o.status.code(), Some(0));
    assert!(stdout(&flags_o).contains("review_required=true\n"), "{}", stdout(&flags_o));
    assert!(
        stdout(&flags_o).contains("review_files=[\"envs/prod.tfvars.json\"]\n"),
        "{}",
        stdout(&flags_o)
    );

    let pos_o = preflight(&r.0, &["upstream", "release"]);
    assert_eq!(stdout(&pos_o), stdout(&flags_o));
}

#[test]
fn detects_manifests_tfvars_json_helm_charts_commas_and_renames() {
    let (r, _bare) = Scratch::repo_with_upstream("infra-all");
    write(&r.0, "envs/a,b/main.tf", "resource \"null_resource\" \"x\" {}\n");
    write(&r.0, "envs/dev/app.tfvars.json", "{}\n");
    write(&r.0, "helm-charts/web/templates/svc.yaml", "kind: Service\n");
    write(
        &r.0,
        "apps/prod/billing.yaml",
        "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: billing\n",
    );
    write(&r.0, "old/cluster.tf", "terraform {}\n");
    git(&r.0, &["add", "."]);
    commit(&r.0, "add infra");
    git(&r.0, &["push", "-q", "origin", "main"]);

    git(&r.0, &["checkout", "-q", "-b", "feat/remove-infra"]);
    std::fs::create_dir_all(r.0.join("docs")).unwrap();
    // Rename an infra file to a non-infra name (committed) and an ordinary-named K8s manifest (staged).
    git(&r.0, &["mv", "old/cluster.tf", "docs/renamed.txt"]);
    commit(&r.0, "rename committed tf");
    git(&r.0, &["mv", "apps/prod/billing.yaml", "docs/notes.txt"]);

    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    let out = stdout(&o);
    assert!(out.contains("review_required=true\n"), "{out}");
    assert!(out.contains("review_files=[\"old/cluster.tf\",\"apps/prod/billing.yaml\"]\n"), "{out}");

    // Also verify new untracked files of each extended infra layout trigger review.
    write(&r.0, "helm-charts/api/templates/cm.yaml", "kind: ConfigMap\n");
    write(&r.0, "envs/stage/vars.tfvars.json", "{}\n");
    write(
        &r.0,
        "generic/manifest.yml",
        "apiVersion: apps/v1\nkind: Deployment\n",
    );
    let o2 = preflight(&r.0, &[]);
    let out2 = stdout(&o2);
    assert!(out2.contains("helm-charts/api/templates/cm.yaml"), "{out2}");
    assert!(out2.contains("envs/stage/vars.tfvars.json"), "{out2}");
    assert!(out2.contains("generic/manifest.yml"), "{out2}");
}

#[test]
fn comma_in_infra_path_is_json_encoded() {
    let (r, _bare) = Scratch::repo_with_upstream("comma");
    write(&r.0, "envs/a,b/main.tf", "terraform {}\n");
    let o = preflight(&r.0, &[]);
    assert_eq!(o.status.code(), Some(0));
    assert!(
        stdout(&o).contains("review_files=[\"envs/a,b/main.tf\"]\n"),
        "{}",
        stdout(&o)
    );
}

#[test]
fn invalid_remote_or_target_exits_two() {
    let r = Scratch::repo("bad-arg");
    let o = preflight(&r.0, &["--target", "+main"]);
    assert_eq!(o.status.code(), Some(2));
}

#[test]
fn outside_a_repo_prints_nothing_on_stdout_and_fails() {
    let d = Scratch::new("norepo");
    let mut c = Command::new(env!("CARGO_BIN_EXE_ship"));
    let o = isolate(c.current_dir(&d.0))
        .env("GIT_CEILING_DIRECTORIES", std::env::temp_dir())
        .arg("preflight")
        .output()
        .unwrap();
    assert!(!o.status.success());
    assert_eq!(stdout(&o), "");
    assert!(stderr(&o).contains("ship:"));
}

#[test]
fn help_exits_zero() {
    let d = Scratch::new("help");
    for flag in ["--help", "-h"] {
        let o = preflight(&d.0, &[flag]);
        assert_eq!(o.status.code(), Some(0), "{flag}");
        assert!(stdout(&o).contains("Usage:"), "{flag}");
    }
}

#[test]
fn closed_stdout_pipe_is_a_quiet_success_and_keeps_the_scope_guard() {
    let (r, _bare) = Scratch::repo_with_upstream("pipe");
    write(&r.0, "new.txt", "n");
    let mut c = Command::new(env!("CARGO_BIN_EXE_ship"));
    isolate(c.current_dir(&r.0))
        .arg("preflight")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().unwrap();
    // Close the read end before the child gets as far as printing.
    drop(child.stdout.take());
    let o = child.wait_with_output().unwrap();
    let err = stderr(&o);
    assert_eq!(o.status.code(), Some(0), "stderr: {err}");
    assert!(!err.contains("ship:"), "stderr: {err}");
    assert!(err.contains(">> WARNING: 1 untracked file(s)"), "stderr: {err}");
}
