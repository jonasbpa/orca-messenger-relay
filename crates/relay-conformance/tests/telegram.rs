//! The built-in Telegram connector passes the suite through the in-process adapter.

use std::sync::Arc;

use relay_conformance::{Target, run};
use relay_connector::Connector;
use relay_connector_telegram::TelegramConnector;

#[tokio::test(flavor = "multi_thread")]
async fn telegram_passes_the_conformance_suite() {
    let target = Target::Builtin(Arc::new(|| Arc::new(TelegramConnector::new()) as Arc<dyn Connector>));
    let report = run(target, vec!["100001".into()]).await;
    println!("{}", report.text());
    assert!(report.passed(), "{}", report.text());
}
