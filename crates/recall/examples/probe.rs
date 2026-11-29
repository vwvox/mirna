//! Try recall on a copy of a Mirna database:
//! `cargo run -p recall --example probe -- <db> <models-root> <words|meaning|both> <query>`
//! Downloads the model into `<models-root>` when it's missing.

use std::sync::Arc;
use std::sync::atomic::AtomicU64;

use recall::{ModelFiles, SearchInput, SearchMode};

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let db = &args[1];
    let models_root = std::path::PathBuf::from(&args[2]);
    let mode = match args[3].as_str() {
        "words" => SearchMode::Words,
        "meaning" => SearchMode::Meaning,
        _ => SearchMode::Both,
    };
    let query = args[4..].join(" ");
    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{db}")).await.unwrap();

    let started = std::time::Instant::now();
    let report = recall::index_changed_sessions(&pool).await.unwrap();
    println!("indexed {report:?} in {:?}", started.elapsed());

    let dir = recall::model_dir(&models_root);
    if !recall::model_status(&dir).downloaded {
        println!("downloading the model…");
        recall::download_model(&dir, Arc::new(AtomicU64::new(0))).await.unwrap();
    }
    let embedder = recall::Embedder::load(&ModelFiles::in_dir(&dir).unwrap()).unwrap();
    let started = std::time::Instant::now();
    let mut total = 0;
    loop {
        let done = recall::embed_missing(&pool, &embedder, 64).await.unwrap();
        total += done;
        if done == 0 {
            break;
        }
    }
    println!("embedded {total} passages in {:?}", started.elapsed());
    println!("{:?}", recall::passage_counts(&pool).await.unwrap());

    let started = std::time::Instant::now();
    let result = recall::search(
        &pool,
        Some(&embedder),
        SearchInput {
            query: query.clone(),
            mode,
            limit: Some(8),
            session_ids: None,
            folder_paths: None,
            kinds: None,
        },
    )
    .await
    .unwrap();
    if std::env::var("PROBE_JSON").is_ok() {
        println!("JSON:{}", serde_json::to_string(&result).unwrap());
        return;
    }
    println!(
        "{} hits for {query:?} in {:?} ({} notes, {} passages)",
        result.hits.len(),
        started.elapsed(),
        result.searched_notes,
        result.searched_passages
    );
    for hit in result.hits {
        let snippet: String = hit
            .snippet
            .iter()
            .map(|p| if p.hit { format!("[{}]", p.text) } else { p.text.clone() })
            .collect();
        println!(
            "- {:.3} {:?} {} | {} | {} @{:?} | {}",
            hit.score,
            hit.matched,
            hit.session_title,
            hit.kind.as_str(),
            hit.speaker,
            hit.moment_ms.map(|ms| format!("{}:{:02}", (ms as i64) / 60_000, ((ms as i64) / 1000) % 60)),
            snippet
        );
    }
}
