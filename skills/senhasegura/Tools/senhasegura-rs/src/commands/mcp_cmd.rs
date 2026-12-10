use anyhow::Result;

use crate::client::SenhaseguraClient;
use crate::mcp::run_stdio_server;

pub async fn run(client: SenhaseguraClient, allow_writes: bool) -> Result<()> {
    run_stdio_server(client, allow_writes).await
}
