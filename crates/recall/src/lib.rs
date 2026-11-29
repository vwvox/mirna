//! "Mirna remembers": every note cut into passages you can search by the
//! words that were said or by what they meant, each with its moment in the
//! note's audio. Shared by the desktop app (⌘K and chat) and the CLI's MCP
//! server, so other apps search the same way.

mod embed;
mod passages;
mod search;
mod store;
mod text;

pub use embed::{
    EMBED_MODEL_ID, Embedder, EmbedKind, ModelFiles, ModelStatus, download_model, model_dir,
    model_status,
};
pub use passages::{PassageDraft, PassageKind, passages_from_export};
pub use search::{
    MatchKind, MomentWord, RecallHit, SearchInput, SearchMode, SearchResult, SnippetPart, search,
};
pub use store::{
    IndexReport, PassageCounts, embed_missing, index_changed_sessions, index_session,
    passage_counts,
};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("database: {0}")]
    Database(#[from] sqlx::Error),
    #[error("note: {0}")]
    Access(#[from] anlg_agent_access::Error),
    #[error("model: {0}")]
    Model(String),
    #[error("download: {0}")]
    Download(String),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;
