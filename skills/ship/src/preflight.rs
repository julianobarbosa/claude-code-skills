//! `ship preflight`: anything-to-deliver check, working-tree scope audit, and infra
//! review trigger. Exits 0 on valid invocation (2 on invalid remote/target).

use crate::push::validate_target;
use crate::{PorcelainZResult, git, parse_porcelain_z, scope_audit_from_status};
use std::collections::HashSet;
use std::io::{self, Write};

/// Print the preflight output. `branch` is resolved before anything is written, so
/// a non-repo leaves stdout empty. Warnings go to stderr after stdout lines.
pub fn run(remote: &str, target: &str) -> io::Result<u8> {
    if let Err(msg) = validate_target(remote, Some(target)) {
        eprintln!("ship: {msg}");
        return Ok(2);
    }

    let branch = git::current_branch()?;

    let ahead = git::log_ahead_of_upstream();
    let ahead_count = if ahead.is_empty() { 0 } else { ahead.split('\n').count() };

    let status_res = git::status_porcelain_z();
    let status_failed = status_res.is_err();
    let parsed = match &status_res {
        Ok(raw) => parse_porcelain_z(raw),
        Err(_) => PorcelainZResult::default(),
    };
    let audit = scope_audit_from_status(parsed.status);
    let scope_clean = !status_failed && audit.ok;
    let s = &audit.status;

    let diff_res = git::committed_diff_paths(remote, target, "HEAD");
    let diff_failed = diff_res.is_err();
    let expanded_untracked = git::expand_untracked_paths(&s.untracked);
    let mut changed = diff_res.as_ref().map(Vec::as_slice).unwrap_or(&[]).to_vec();
    changed.extend(s.staged.iter().cloned());
    changed.extend(s.unstaged.iter().cloned());
    changed.extend(expanded_untracked.iter().cloned());
    changed.extend(parsed.renamed_from.iter().cloned());

    let repo_root = git::top_level();
    let target_ref = format!("{remote}/{target}");
    let git_refs: Vec<&str> = if diff_failed {
        vec!["HEAD"]
    } else {
        vec!["HEAD", target_ref.as_str()]
    };
    let untracked: HashSet<&str> = expanded_untracked.iter().map(String::as_str).collect();
    let infra = git::detect_infra_files(&changed, repo_root.as_deref(), true, &git_refs, &untracked);

    let failed = diff_failed || status_failed;
    let review_required = failed || !infra.is_empty();
    let review_files_json = if infra.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&infra).unwrap_or_default())
    };

    // Keep the stdout result: a closed pipe must not silence the stderr guard below.
    let stdout_result = (|| {
        let mut out = io::stdout().lock();
        writeln!(out, "branch={branch}")?;
        writeln!(out, "commits_ahead_of_upstream={ahead_count}")?;
        writeln!(out, "staged={}", s.staged.len())?;
        writeln!(out, "unstaged={}", s.unstaged.len())?;
        writeln!(out, "untracked={}", s.untracked.len())?;
        writeln!(out, "scope_clean={scope_clean}")?;
        writeln!(out, "review_required={review_required}")?;
        if failed {
            writeln!(out, "review_diff_failed=true")?;
        }
        if let Some(json) = &review_files_json {
            writeln!(out, "review_files={json}")?;
        }
        out.flush()
    })();

    // Best effort: a closed stderr must not turn an advisory check into a failure.
    let mut err = io::stderr().lock();
    if !s.unstaged.is_empty() {
        let _ = writeln!(
            err,
            ">> WARNING: {} file(s) changed but not staged: {}",
            s.unstaged.len(),
            s.unstaged.join(", ")
        );
    }
    if !s.untracked.is_empty() {
        let _ = writeln!(
            err,
            ">> WARNING: {} untracked file(s): {}",
            s.untracked.len(),
            s.untracked.join(", ")
        );
    }
    if !scope_clean {
        let _ = writeln!(
            err,
            ">> Confirm these don't belong in this PR before committing (the PR #192 guard)."
        );
    }
    if let Err(e) = &status_res {
        let _ = writeln!(
            err,
            ">> WARNING: git status failed ({e}); failing closed with review_required=true."
        );
    }
    if let Err(e) = &diff_res {
        let _ = writeln!(
            err,
            ">> WARNING: could not diff '{target_ref}...HEAD' ({e}); failing closed with review_required=true."
        );
    }
    if !infra.is_empty() {
        let _ = writeln!(
            err,
            ">> {} infra file(s) in this change: run the adversarial review (references/infra-review.md) before ship-pr.",
            infra.len()
        );
    }
    stdout_result.map(|()| 0)
}
