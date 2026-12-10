use anyhow::Result;
use serde_json::json;

use crate::catalog::search_catalog;
use crate::cli::OutputFormat;

pub fn run(
    query: Option<&str>,
    module: Option<&str>,
    method: Option<&str>,
    api_version: Option<&str>,
    limit: usize,
    output: OutputFormat,
) -> Result<()> {
    let hits = search_catalog(query, module, method, api_version, limit);
    match output {
        OutputFormat::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "count": hits.len(),
                    "hits": hits
                }))?
            );
        }
        OutputFormat::Table => {
            if hits.is_empty() {
                println!("No matching API catalog entries found.");
                return Ok(());
            }
            println!(
                "{:<10} {:<4} {:<7} {:<40} {}",
                "MODULE", "VER", "METHOD", "PATH", "SAFETY"
            );
            for h in &hits {
                let e = &h.entry;
                println!(
                    "{:<10} {:<4} {:<7} {:<40} {}",
                    e.module, e.api_version, e.method, e.path, e.safety_level
                );
            }
        }
    }
    Ok(())
}
