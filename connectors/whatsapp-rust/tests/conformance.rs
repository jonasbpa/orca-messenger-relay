//! The built-in whatsapp-rust connector passes the suite through the in-process adapter
//! (conformance mode: no network, no session).

use std::sync::Arc;

use relay_conformance::{Target, run};
use relay_connector::Connector;
use relay_connector_whatsapp_rust::WhatsAppConnector;

#[tokio::test(flavor = "multi_thread")]
async fn whatsapp_rust_passes_the_conformance_suite() {
    let target = Target::Builtin(Arc::new(|| Arc::new(WhatsAppConnector::new()) as Arc<dyn Connector>));
    let report = run(target, vec!["15551234567".into()]).await;
    assert!(report.passed(), "{}", report.text());
}
