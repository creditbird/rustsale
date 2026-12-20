CREATE TABLE IF NOT EXISTS leads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                company TEXT NOT NULL,
                status TEXT NOT NULL,
                value REAL NOT NULL DEFAULT 0.0,
                last_activity TEXT NOT NULL,
                owner TEXT NOT NULL,
                email TEXT NOT NULL,
                phone TEXT NOT NULL,
                about TEXT,
                address TEXT,
                has_zalo INTEGER DEFAULT NULL,
                zalo_reached INTEGER NOT NULL DEFAULT 0,
                zalo_uid TEXT,
                zalo_status TEXT DEFAULT 'UNTESTED',
                relationship_status TEXT DEFAULT 'UNKNOWN',
                last_lookup_attempt TEXT
            , currency TEXT NOT NULL DEFAULT 'VND', leadgen_id TEXT, custom_fields_json TEXT NOT NULL DEFAULT '{}')
-- @@
CREATE TRIGGER IF NOT EXISTS validate_lead_currency_insert
             BEFORE INSERT ON leads
             FOR EACH ROW
             WHEN NEW.currency NOT IN ('VND', 'USD')
             BEGIN
                 SELECT RAISE(ABORT, 'Invalid currency: must be VND or USD');
             END
-- @@
CREATE TRIGGER IF NOT EXISTS validate_lead_currency_update
             BEFORE UPDATE OF currency ON leads
             FOR EACH ROW
             WHEN NEW.currency NOT IN ('VND', 'USD')
             BEGIN
                 SELECT RAISE(ABORT, 'Invalid currency: must be VND or USD');
             END
-- @@
CREATE TABLE IF NOT EXISTS "channel_identities" (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER,
                channel TEXT NOT NULL CHECK (channel IN ('zalo', 'whatsapp', 'messenger', 'email')),
                channel_account_id INTEGER,
                identity_namespace TEXT NOT NULL,
                external_id TEXT NOT NULL,
                normalized_address TEXT,
                display_name TEXT,
                avatar_url TEXT,
                profile_synced_at TEXT,
                profile_sync_error TEXT,
                profile_sync_attempts INTEGER NOT NULL DEFAULT 0,
                next_profile_retry_at TEXT,
                link_source TEXT NOT NULL DEFAULT 'unlinked',
                link_confidence REAL,
                verified_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE SET NULL,
                FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_channel_identities_lead ON channel_identities(lead_id, channel)
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_identities_legacy_unique 
            ON channel_identities(channel, identity_namespace, external_id) 
            WHERE channel_account_id IS NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_identities_page_unique 
            ON channel_identities(channel, channel_account_id, identity_namespace, external_id) 
            WHERE channel_account_id IS NOT NULL
-- @@
CREATE INDEX IF NOT EXISTS idx_channel_identities_ext ON channel_identities(external_id, channel, channel_account_id)
-- @@
CREATE TABLE IF NOT EXISTS facebook_page_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_account_id INTEGER NOT NULL UNIQUE,
                page_id TEXT NOT NULL UNIQUE,
                access_token_encrypted TEXT NOT NULL,
                token_status TEXT NOT NULL DEFAULT 'valid' CHECK (token_status IN ('valid', 'invalid', 'expired', 'revoked')),
                granted_scopes_json TEXT NOT NULL DEFAULT '[]',
                last_validated_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
            )
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_leadgen_id ON leads(leadgen_id) WHERE leadgen_id IS NOT NULL
-- @@
CREATE TABLE IF NOT EXISTS channel_sync_dead_letters (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_account_id INTEGER NOT NULL,
                scope TEXT NOT NULL,
                event_id INTEGER NOT NULL,
                item_index INTEGER NOT NULL DEFAULT 0,
                event_type TEXT NOT NULL,
                event_key TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                error_reason TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'resolved', 'ignored', 'failed')),
                attempts INTEGER NOT NULL DEFAULT 0,
                next_retry_at TEXT,
                owner_id TEXT,
                claim_deadline TEXT,
                resolved_at TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE,
                UNIQUE(channel_account_id, scope, event_id, item_index)
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_dead_letters_account_scope ON channel_sync_dead_letters(channel_account_id, scope)
-- @@
CREATE INDEX IF NOT EXISTS idx_dead_letters_status ON channel_sync_dead_letters(status, next_retry_at)
-- @@
CREATE TABLE IF NOT EXISTS channel_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL CHECK (channel IN ('zalo', 'whatsapp', 'messenger', 'email')),
    provider_account_key TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    connection_status TEXT NOT NULL DEFAULT 'disconnected',
    last_connected_at TEXT,
    last_error TEXT,
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, self_external_id TEXT,
    UNIQUE(channel, provider_account_key)
)
-- @@
CREATE TABLE IF NOT EXISTS channel_conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_account_id INTEGER NOT NULL,
    external_thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'group', 'email_thread', 'newsletter')),
    title TEXT,
    avatar_url TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    last_message_at TEXT,
    last_synced_at TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    pinned_at TEXT,
    is_muted INTEGER NOT NULL DEFAULT 0,
    muted_until TEXT,
    is_manual_unread INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(channel_account_id, external_thread_id, kind),
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS conversation_participants (
    conversation_id INTEGER NOT NULL,
    identity_id INTEGER NOT NULL,
    participant_role TEXT NOT NULL DEFAULT 'member',
    joined_at TEXT,
    left_at TEXT,
    PRIMARY KEY(conversation_id, identity_id),
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(identity_id) REFERENCES channel_identities(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    sender_identity_id INTEGER,
    direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'system')),
    provider_message_id TEXT,
    provider_client_message_id TEXT,
    local_request_id TEXT,
    content_type TEXT NOT NULL,
    text_content TEXT,
    content_json TEXT NOT NULL DEFAULT '{}',
    raw_payload_json TEXT,
    provider_timestamp TEXT,
    ingested_at TEXT NOT NULL,
    sent_at TEXT,
    edited_at TEXT,
    removed_at TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    error_code TEXT,
    error_message TEXT,
    reply_to_message_id INTEGER,
    reply_sender_identity_id INTEGER, send_batch_id TEXT, batch_index INTEGER,
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(sender_identity_id) REFERENCES channel_identities(id) ON DELETE SET NULL,
    FOREIGN KEY(reply_to_message_id) REFERENCES messages(id) ON DELETE SET NULL,
    FOREIGN KEY(reply_sender_identity_id) REFERENCES channel_identities(id) ON DELETE SET NULL
)
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider_unique
ON messages(conversation_id, provider_message_id)
WHERE provider_message_id IS NOT NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_local_request_unique
ON messages(local_request_id)
WHERE local_request_id IS NOT NULL
-- @@
CREATE INDEX IF NOT EXISTS idx_messages_timeline
ON messages(conversation_id, provider_timestamp, ingested_at, id)
-- @@
CREATE INDEX IF NOT EXISTS idx_messages_inbox_calc
ON messages(conversation_id, direction, status, ingested_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_messages_inbox_recent
ON messages(conversation_id, provider_timestamp DESC, ingested_at DESC, id DESC)
-- @@
CREATE INDEX IF NOT EXISTS idx_messages_conv_occurred
ON messages(conversation_id, COALESCE(provider_timestamp, ingested_at) DESC, id DESC)
-- @@
CREATE INDEX IF NOT EXISTS idx_participants_active
ON conversation_participants(conversation_id, left_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_participants_identity
ON conversation_participants(identity_id, conversation_id)
-- @@
CREATE TABLE IF NOT EXISTS message_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    provider_attachment_id TEXT,
    attachment_type TEXT NOT NULL,
    file_name TEXT,
    mime_type TEXT,
    size_bytes INTEGER,
    remote_url TEXT,
    local_path TEXT,
    thumbnail_url TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_attachments_remote
ON message_attachments(message_id, remote_url)
WHERE remote_url IS NOT NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_attachments_provider
ON message_attachments(message_id, provider_attachment_id)
WHERE provider_attachment_id IS NOT NULL
-- @@
CREATE TABLE IF NOT EXISTS message_reactions (
    message_id INTEGER NOT NULL,
    actor_external_id TEXT NOT NULL,
    reaction TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    reacted_at TEXT,
    removed_at TEXT,
    PRIMARY KEY(message_id, actor_external_id, reaction),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS message_receipts (
    message_id INTEGER NOT NULL,
    recipient_external_id TEXT NOT NULL DEFAULT '',
    receipt_type TEXT NOT NULL CHECK (receipt_type IN ('accepted', 'sent', 'delivered', 'read', 'failed')),
    occurred_at TEXT NOT NULL,
    raw_payload_json TEXT,
    PRIMARY KEY(message_id, recipient_external_id, receipt_type),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS channel_sync_checkpoints (
    channel_account_id INTEGER NOT NULL,
    scope TEXT NOT NULL,
    cursor TEXT,
    last_event_at TEXT,
    last_success_at TEXT,
    reconnect_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(channel_account_id, scope),
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS channel_account_migration_markers (
    channel_account_id INTEGER NOT NULL,
    migration_key TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY(channel_account_id, migration_key),
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS pending_message_reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_account_id INTEGER NOT NULL,
    external_thread_id TEXT NOT NULL,
    conversation_kind TEXT NOT NULL CHECK (conversation_kind IN ('direct', 'group')),
    provider_event_id TEXT NOT NULL DEFAULT '',
    provider_message_id TEXT NOT NULL DEFAULT '',
    provider_client_message_id TEXT NOT NULL DEFAULT '',
    actor_external_id TEXT NOT NULL,
    reaction TEXT NOT NULL,
    removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
    occurred_at TEXT NOT NULL,
    raw_payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(
        channel_account_id,
        external_thread_id,
        conversation_kind,
        provider_event_id,
        provider_message_id,
        provider_client_message_id,
        actor_external_id,
        reaction,
        removed
    ),
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_pending_message_reactions_provider_message
ON pending_message_reactions(
    channel_account_id,
    external_thread_id,
    conversation_kind,
    provider_message_id,
    occurred_at,
    id
)
-- @@
CREATE INDEX IF NOT EXISTS idx_pending_message_reactions_provider_client
ON pending_message_reactions(
    channel_account_id,
    external_thread_id,
    conversation_kind,
    provider_client_message_id,
    occurred_at,
    id
)
-- @@
CREATE TABLE IF NOT EXISTS message_outbox_jobs (
    id TEXT PRIMARY KEY,
    message_id INTEGER NOT NULL UNIQUE,
    channel_account_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'retry_wait', 'completed', 'failed', 'cancelled')),
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_conversations_last_message
ON channel_conversations(last_message_at DESC, id DESC)
-- @@
CREATE INDEX IF NOT EXISTS idx_outbox_claim
ON message_outbox_jobs(status, next_attempt_at, created_at)
-- @@
CREATE TABLE IF NOT EXISTS message_send_batches (
    id TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    channel_account_id INTEGER NOT NULL,
    client_batch_id TEXT NOT NULL,
    reply_to_message_id INTEGER,
    part_count INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'partial', 'sent', 'failed')),
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE(channel_account_id, client_batch_id),
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE,
    FOREIGN KEY(reply_to_message_id) REFERENCES messages(id) ON DELETE SET NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_send_batches_conversation_created
ON message_send_batches(conversation_id, created_at, id)
-- @@
CREATE TABLE IF NOT EXISTS conversation_staged_attachments (
    id TEXT PRIMARY KEY,
    conversation_id INTEGER NOT NULL,
    staged_attachment_id TEXT NOT NULL UNIQUE,
    media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'audio', 'file')),
    mime_type TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    local_path TEXT NOT NULL,
    thumbnail_path TEXT,
    width INTEGER,
    height INTEGER,
    duration_seconds REAL,
    status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'claimed', 'discarded', 'expired')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    claimed_at TEXT,
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_staged_attachments_cleanup
ON conversation_staged_attachments(status, expires_at, created_at)
-- @@
CREATE TABLE IF NOT EXISTS conversation_quick_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shortcut TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    body_text TEXT NOT NULL,
    category TEXT,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    usage_count INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_quick_templates_active_shortcut
ON conversation_quick_templates(is_active, shortcut)
-- @@
CREATE TABLE IF NOT EXISTS message_mentions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    identity_id INTEGER,
    external_id TEXT,
    display_text TEXT NOT NULL,
    start_utf16 INTEGER NOT NULL,
    length_utf16 INTEGER NOT NULL CHECK (length_utf16 > 0),
    created_at TEXT NOT NULL,
    UNIQUE(message_id, start_utf16, length_utf16),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY(identity_id) REFERENCES channel_identities(id) ON DELETE SET NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_message_mentions_message
ON message_mentions(message_id)
-- @@
CREATE TABLE IF NOT EXISTS reaction_mutations (
    client_mutation_id TEXT PRIMARY KEY,
    message_id INTEGER NOT NULL,
    reaction_code TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    count INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed', 'delivery_unknown')),
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_reaction_mutations_message
ON reaction_mutations(message_id, created_at)
-- @@
CREATE TABLE IF NOT EXISTS message_forward_operations (
    client_operation_id TEXT PRIMARY KEY,
    source_message_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'partial', 'sent', 'failed', 'delivery_unknown')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(source_message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_forward_operations_source
ON message_forward_operations(source_message_id)
-- @@
CREATE TABLE IF NOT EXISTS message_forward_targets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_operation_id TEXT NOT NULL,
    target_conversation_id INTEGER NOT NULL,
    send_batch_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'delivery_unknown')),
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(client_operation_id, target_conversation_id),
    FOREIGN KEY(client_operation_id) REFERENCES message_forward_operations(client_operation_id) ON DELETE CASCADE,
    FOREIGN KEY(target_conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(send_batch_id) REFERENCES message_send_batches(id) ON DELETE SET NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_forward_targets_operation
ON message_forward_targets(client_operation_id, status)
-- @@
CREATE TABLE IF NOT EXISTS conversation_pinned_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    pinned_by TEXT,
    pinned_at TEXT NOT NULL,
    UNIQUE(conversation_id, message_id),
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_pinned_messages_conversation
ON conversation_pinned_messages(conversation_id, pinned_at DESC)
-- @@
CREATE TABLE IF NOT EXISTS deleted_conversations (
    channel_account_id INTEGER NOT NULL,
    external_thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY(channel_account_id, external_thread_id, kind)
)
-- @@
CREATE TABLE IF NOT EXISTS pending_spool_cleanups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    local_path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
)
-- @@
CREATE TABLE IF NOT EXISTS facebook_upload_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL REFERENCES facebook_scheduled_posts(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL,
    upload_type TEXT NOT NULL DEFAULT 'video' CHECK (upload_type IN ('video', 'reel')),
    upload_session_id TEXT NOT NULL UNIQUE,
    video_id TEXT,
    file_path TEXT NOT NULL,
    file_hash TEXT NOT NULL,
    file_size_bytes INTEGER NOT NULL,
    start_offset INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'init_pending' CHECK (status IN ('init_pending', 'in_progress', 'finishing', 'completed', 'failed')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT,
    lease_deadline TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)
-- @@
CREATE TABLE IF NOT EXISTS meta_deletion_pending_cleanups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    local_path TEXT NOT NULL,
    created_at TEXT NOT NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_meta_del_cleanups_task ON meta_deletion_pending_cleanups(task_id)
-- @@
CREATE TABLE IF NOT EXISTS facebook_scheduled_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_group_id TEXT NOT NULL,
    channel_account_id INTEGER NOT NULL,
    page_id TEXT NOT NULL,
    post_type TEXT NOT NULL CHECK (post_type IN ('status', 'link', 'photo', 'multi_photo', 'video', 'reel')),
    message TEXT NOT NULL,
    link_url TEXT,
    media_paths_json TEXT NOT NULL DEFAULT '[]',
    scheduling_mode TEXT NOT NULL DEFAULT 'meta' CHECK (scheduling_mode IN ('meta', 'local_queued')),
    scheduled_publish_time TEXT,
    publish_attempted_at TEXT,
    next_retry_at TEXT,
    remote_post_id TEXT,
    upload_session_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'publishing', 'scheduled_on_meta', 'published', 'failed', 'delivery_unknown', 'overdue_prompt')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT,
    claim_deadline TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_fb_scheduled_posts_group ON facebook_scheduled_posts(draft_group_id)
-- @@
CREATE TABLE IF NOT EXISTS facebook_comment_automations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_account_id INTEGER NOT NULL,
    page_id TEXT NOT NULL,
    rule_name TEXT NOT NULL,
    post_ids_json TEXT NOT NULL DEFAULT '[]',
    keywords_json TEXT NOT NULL DEFAULT '[]',
    match_mode TEXT NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact', 'regex', 'all')),
    auto_like INTEGER NOT NULL DEFAULT 1 CHECK (auto_like IN (0, 1)),
    public_reply_template TEXT,
    private_reply_template TEXT,
    is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE
)
-- @@
CREATE TABLE IF NOT EXISTS facebook_comment_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id TEXT NOT NULL UNIQUE,
    page_id TEXT NOT NULL,
    post_id TEXT,
    sender_psid TEXT NOT NULL,
    sender_name TEXT,
    comment_text TEXT,
    automation_id INTEGER,
    like_status TEXT NOT NULL DEFAULT 'none' CHECK (like_status IN ('none', 'processing', 'success', 'failed')),
    public_reply_status TEXT NOT NULL DEFAULT 'none' CHECK (public_reply_status IN ('none', 'processing', 'success', 'failed')),
    private_reply_status TEXT NOT NULL DEFAULT 'none' CHECK (private_reply_status IN ('none', 'processing', 'success', 'failed', 'skipped', 'delivery_unknown')),
    owner_id TEXT,
    claim_deadline TEXT,
    skip_reason TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(automation_id) REFERENCES facebook_comment_automations(id) ON DELETE SET NULL
)
-- @@
CREATE INDEX IF NOT EXISTS idx_fb_comment_logs_page_date ON facebook_comment_logs(page_id, created_at)
-- @@
CREATE TABLE IF NOT EXISTS conversation_deltas (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    lead_id INTEGER,
    channel TEXT NOT NULL CHECK (channel IN ('zalo', 'whatsapp', 'messenger', 'email')),
    message_id INTEGER NOT NULL,
    event_type TEXT NOT NULL DEFAULT 'message',
    payload_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY(conversation_id) REFERENCES channel_conversations(id) ON DELETE CASCADE,
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
)
-- @@
CREATE INDEX IF NOT EXISTS idx_conversation_deltas_conv ON conversation_deltas(conversation_id, sequence)
-- @@
CREATE INDEX IF NOT EXISTS idx_conversation_deltas_seq ON conversation_deltas(sequence)
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_deltas_message_event ON conversation_deltas(message_id, event_type)
-- @@
CREATE TABLE IF NOT EXISTS whatsapp_sessions (
            channel_account_id INTEGER PRIMARY KEY REFERENCES channel_accounts(id) ON DELETE RESTRICT,
            account_key TEXT NOT NULL UNIQUE,
            phone_number TEXT NOT NULL,
            lid TEXT,
            push_name TEXT,
            avatar_url TEXT,
            session_db_filename TEXT NOT NULL,
            is_valid INTEGER NOT NULL DEFAULT 1 CHECK (is_valid IN (0, 1)),
            last_connected_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
-- @@
CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_phone
        ON whatsapp_sessions(phone_number)
-- @@
CREATE TABLE IF NOT EXISTS whatsapp_lid_pn_mappings (
            lid TEXT PRIMARY KEY,
            phone_e164 TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
-- @@
CREATE INDEX IF NOT EXISTS idx_whatsapp_lid_pn_phone
        ON whatsapp_lid_pn_mappings(phone_e164)
-- @@
CREATE TABLE IF NOT EXISTS contact_suppression_list (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'zalo', 'email', 'messenger')),
            phone_or_email TEXT NOT NULL,
            reason TEXT NOT NULL,
            source TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(channel, phone_or_email)
        )
-- @@
CREATE INDEX IF NOT EXISTS idx_suppression_lookup
        ON contact_suppression_list(channel, phone_or_email)
-- @@
CREATE TABLE IF NOT EXISTS whatsapp_outreach_campaigns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            template_id INTEGER,
            status TEXT NOT NULL CHECK (status IN ('draft', 'queued', 'running', 'pausing', 'paused', 'completed', 'partial', 'failed', 'cancelled')),
            total_recipients INTEGER NOT NULL DEFAULT 0,
            sent_count INTEGER NOT NULL DEFAULT 0,
            delivered_count INTEGER NOT NULL DEFAULT 0,
            read_count INTEGER NOT NULL DEFAULT 0,
            failed_count INTEGER NOT NULL DEFAULT 0,
            skipped_count INTEGER NOT NULL DEFAULT 0,
            assigned_account_ids_json TEXT NOT NULL DEFAULT '[]',
            rate_limit_min_delay_secs INTEGER NOT NULL DEFAULT 8,
            rate_limit_max_delay_secs INTEGER NOT NULL DEFAULT 20,
            burst_limit_per_batch INTEGER NOT NULL DEFAULT 25,
            burst_pause_secs INTEGER NOT NULL DEFAULT 60,
            quiet_hours_enabled INTEGER NOT NULL DEFAULT 1 CHECK (quiet_hours_enabled IN (0, 1)),
            quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
            quiet_hours_end TEXT NOT NULL DEFAULT '07:30',
            timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
            last_heartbeat_at TEXT,
            started_at TEXT,
            completed_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
-- @@
CREATE INDEX IF NOT EXISTS idx_wa_outreach_campaigns_status
        ON whatsapp_outreach_campaigns(status, updated_at)
-- @@
CREATE TABLE IF NOT EXISTS whatsapp_campaign_recipients (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            campaign_id INTEGER NOT NULL REFERENCES whatsapp_outreach_campaigns(id) ON DELETE CASCADE,
            lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
            recipient_phone_raw TEXT NOT NULL,
            recipient_phone_e164 TEXT NOT NULL,
            recipient_jid TEXT NOT NULL,
            assigned_channel_account_id INTEGER REFERENCES channel_accounts(id) ON DELETE SET NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'sent', 'delivered', 'read', 'failed', 'skipped', 'blocked', 'delivery_unknown')),
            skip_reason TEXT,
            rendered_text TEXT,
            rendered_image_url TEXT,
            message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
            outbox_job_id TEXT REFERENCES message_outbox_jobs(id) ON DELETE SET NULL,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            last_attempt_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(campaign_id, recipient_phone_e164)
        )
-- @@
CREATE INDEX IF NOT EXISTS idx_wa_campaign_recipients_claim
        ON whatsapp_campaign_recipients(campaign_id, status, id)
-- @@
CREATE TABLE IF NOT EXISTS zalo_sessions (
            imei TEXT PRIMARY KEY,
            user_agent TEXT NOT NULL,
            cookies_json TEXT NOT NULL,
            language TEXT NOT NULL,
            display_name TEXT,
            avatar TEXT,
            auth_status TEXT NOT NULL DEFAULT 'unknown',
            auth_checked_at TEXT,
            auth_error TEXT,
            zalo_uid TEXT,
            channel_account_id INTEGER REFERENCES channel_accounts(id) ON DELETE SET NULL
         )
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_fb_upload_active_unique
         ON facebook_upload_sessions(post_id, page_id, upload_type, file_hash, file_size_bytes)
         WHERE status IN ('init_pending', 'in_progress', 'finishing')
-- @@
CREATE INDEX IF NOT EXISTS idx_fb_scheduled_posts_status
         ON facebook_scheduled_posts(status, scheduled_publish_time, next_retry_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_zalo_sessions_zalo_uid
           ON zalo_sessions(zalo_uid)
           WHERE zalo_uid IS NOT NULL AND zalo_uid != ''
-- @@
CREATE INDEX IF NOT EXISTS idx_zalo_sessions_account_id
           ON zalo_sessions(channel_account_id)
           WHERE channel_account_id IS NOT NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_send_batch_part
           ON messages(send_batch_id, batch_index)
           WHERE send_batch_id IS NOT NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider_client_unique
           ON messages(conversation_id, provider_client_message_id)
           WHERE provider_client_message_id IS NOT NULL
-- @@
CREATE INDEX IF NOT EXISTS idx_messages_reply_sender_identity
           ON messages(reply_sender_identity_id)
           WHERE reply_sender_identity_id IS NOT NULL
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_accounts_zalo_self_ext_id
           ON channel_accounts(self_external_id)
           WHERE channel = 'zalo' AND self_external_id IS NOT NULL AND self_external_id != ''
-- @@
CREATE TABLE IF NOT EXISTS activities (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER NOT NULL,
                activity_type TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL,
                performed_by TEXT NOT NULL,
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE
            )
-- @@
CREATE TABLE IF NOT EXISTS deals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER NOT NULL,
                title TEXT NOT NULL,
                value REAL NOT NULL DEFAULT 0.0,
                stage TEXT NOT NULL,
                created_at TEXT NOT NULL,
                currency TEXT NOT NULL DEFAULT 'VND',
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE
            )
-- @@
CREATE TRIGGER IF NOT EXISTS validate_deal_currency_insert
             BEFORE INSERT ON deals
             FOR EACH ROW
             WHEN NEW.currency NOT IN ('VND', 'USD')
             BEGIN
                 SELECT RAISE(ABORT, 'Invalid currency: must be VND or USD');
             END
-- @@
CREATE TRIGGER IF NOT EXISTS validate_deal_currency_update
             BEFORE UPDATE OF currency ON deals
             FOR EACH ROW
             WHEN NEW.currency NOT IN ('VND', 'USD')
             BEGIN
                 SELECT RAISE(ABORT, 'Invalid currency: must be VND or USD');
             END
-- @@
CREATE TABLE IF NOT EXISTS outreach_templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                content TEXT NOT NULL,
                image_url TEXT,
                created_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE
            )
-- @@
CREATE TABLE IF NOT EXISTS lead_categories (
                lead_id INTEGER NOT NULL,
                category_id INTEGER NOT NULL,
                PRIMARY KEY (lead_id, category_id),
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE,
                FOREIGN KEY(category_id) REFERENCES categories(id) ON DELETE CASCADE
            )
-- @@
CREATE TABLE IF NOT EXISTS outreach_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER NOT NULL,
                template_id INTEGER NOT NULL,
                channel TEXT NOT NULL DEFAULT 'OMNICHANNEL',
                status TEXT NOT NULL,
                error_message TEXT,
                sent_at TEXT NOT NULL,
                session_imei TEXT NOT NULL,
                idempotency_key TEXT UNIQUE,
                provider_message_id TEXT,
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE,
                FOREIGN KEY(template_id) REFERENCES outreach_templates(id) ON DELETE CASCADE
            )
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_outreach_history_idempotency ON outreach_history(idempotency_key)
-- @@
CREATE UNIQUE INDEX IF NOT EXISTS idx_outreach_channel_provider_msg_id
             ON outreach_history(channel, provider_message_id)
             WHERE provider_message_id IS NOT NULL
-- @@
CREATE INDEX IF NOT EXISTS idx_lead_categories_category ON lead_categories(category_id)
-- @@
CREATE INDEX IF NOT EXISTS idx_outreach_history_lead ON outreach_history(lead_id)
-- @@
CREATE TABLE IF NOT EXISTS smtp_servers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                host TEXT NOT NULL,
                port INTEGER NOT NULL,
                username TEXT NOT NULL,
                password TEXT NOT NULL,
                from_email TEXT NOT NULL,
                from_name TEXT NOT NULL,
                security TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS email_templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                subject TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS email_outreach_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER NOT NULL,
                template_id INTEGER NOT NULL,
                smtp_id INTEGER NOT NULL,
                status TEXT NOT NULL,
                error_message TEXT,
                sent_at TEXT NOT NULL,
                FOREIGN KEY(lead_id) REFERENCES leads(id) ON DELETE CASCADE,
                FOREIGN KEY(template_id) REFERENCES email_templates(id) ON DELETE CASCADE,
                FOREIGN KEY(smtp_id) REFERENCES smtp_servers(id) ON DELETE CASCADE
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_email_outreach_history_lead ON email_outreach_history(lead_id)
-- @@
CREATE TABLE IF NOT EXISTS google_maps_scrape_jobs (
                id TEXT PRIMARY KEY,
                mode TEXT NOT NULL,
                keyword TEXT NOT NULL,
                location TEXT,
                bbox_json TEXT,
                step_km REAL,
                headless INTEGER NOT NULL CHECK (headless IN (0, 1)),
                profile_dir TEXT NOT NULL DEFAULT '',
                blocked_url TEXT,
                status TEXT NOT NULL,
                stage TEXT NOT NULL,
                total_units INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
                processed_units INTEGER NOT NULL DEFAULT 0 CHECK (processed_units >= 0),
                failed_units INTEGER NOT NULL DEFAULT 0 CHECK (failed_units >= 0),
                businesses_discovered INTEGER NOT NULL DEFAULT 0 CHECK (businesses_discovered >= 0),
                businesses_qualified INTEGER NOT NULL DEFAULT 0 CHECK (businesses_qualified >= 0),
                leads_created INTEGER NOT NULL DEFAULT 0 CHECK (leads_created >= 0),
                last_error_kind TEXT,
                last_error_message TEXT,
                action_required TEXT,
                event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (event_sequence >= 0),
                version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
                run_generation INTEGER NOT NULL DEFAULT 0 CHECK (run_generation >= 0),
                created_at TEXT NOT NULL,
                started_at TEXT,
                updated_at TEXT NOT NULL,
                completed_at TEXT,
                coverage_truncated INTEGER NOT NULL DEFAULT 0
                    CHECK (coverage_truncated IN (0, 1)),
                owner_id TEXT,
                heartbeat_at TEXT
            )
-- @@
CREATE TABLE IF NOT EXISTS google_maps_scrape_units (
                id TEXT PRIMARY KEY,
                job_id TEXT NOT NULL,
                unit_key TEXT NOT NULL,
                unit_type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL,
                depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
                attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
                next_retry_at TEXT,
                last_error_kind TEXT,
                last_error_message TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT,
                UNIQUE (job_id, unit_key),
                UNIQUE (job_id, id),
                FOREIGN KEY (job_id) REFERENCES google_maps_scrape_jobs(id) ON DELETE CASCADE
            )
-- @@
CREATE TABLE IF NOT EXISTS google_maps_scrape_results (
                id TEXT PRIMARY KEY,
                job_id TEXT NOT NULL,
                source_unit_id TEXT NOT NULL,
                place_id TEXT,
                canonical_url TEXT,
                dedup_key TEXT NOT NULL,
                name TEXT NOT NULL,
                phone TEXT,
                normalized_phone TEXT,
                email TEXT,
                normalized_email TEXT,
                address TEXT,
                website TEXT,
                facebook TEXT,
                zalo TEXT,
                latitude REAL,
                longitude REAL,
                inside_requested_area INTEGER CHECK (inside_requested_area IN (0, 1)),
                detail_status TEXT NOT NULL,
                enrichment_status TEXT NOT NULL,
                import_status TEXT NOT NULL,
                last_error_kind TEXT,
                last_error_message TEXT,
                first_seen_at TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                UNIQUE (job_id, dedup_key),
                FOREIGN KEY (job_id) REFERENCES google_maps_scrape_jobs(id) ON DELETE CASCADE,
                FOREIGN KEY (job_id, source_unit_id)
                    REFERENCES google_maps_scrape_units(job_id, id) ON DELETE CASCADE
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_google_maps_jobs_status
             ON google_maps_scrape_jobs(status, updated_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_google_maps_units_job_status
             ON google_maps_scrape_units(job_id, status, next_retry_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_google_maps_units_job_created
             ON google_maps_scrape_units(job_id, status, created_at, id)
-- @@
CREATE INDEX IF NOT EXISTS idx_google_maps_results_job_import
             ON google_maps_scrape_results(job_id, import_status, enrichment_status)
-- @@
CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone)
-- @@
CREATE INDEX IF NOT EXISTS idx_leads_email_normalized
             ON leads(lower(trim(email)))
-- @@
CREATE TABLE IF NOT EXISTS template_folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                color TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS templates (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                folder_id INTEGER REFERENCES template_folders(id) ON DELETE SET NULL,
                name TEXT NOT NULL,
                channel TEXT NOT NULL,
                stage TEXT,
                subject TEXT,
                content TEXT NOT NULL,
                media_url TEXT,
                ai_prompt TEXT,
                tags_json TEXT,
                usage_count INTEGER NOT NULL DEFAULT 0,
                last_used_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_templates_channel ON templates(channel)
-- @@
CREATE INDEX IF NOT EXISTS idx_templates_folder ON templates(folder_id)
-- @@
CREATE INDEX IF NOT EXISTS idx_templates_stage ON templates(stage)
-- @@
CREATE TABLE IF NOT EXISTS campaigns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT,
                channel_type TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'DRAFT',
                audience_filter_json TEXT,
                schedule_config_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS campaign_steps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                step_order INTEGER NOT NULL,
                channel TEXT NOT NULL,
                delay_minutes INTEGER NOT NULL DEFAULT 0,
                condition_type TEXT NOT NULL DEFAULT 'ALWAYS',
                template_content TEXT NOT NULL,
                ai_prompt_override TEXT,
                created_at TEXT NOT NULL,
                template_id INTEGER REFERENCES templates(id) ON DELETE SET NULL
            , retired_at TEXT)
-- @@
CREATE TABLE IF NOT EXISTS campaign_executions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
                step_id INTEGER NOT NULL REFERENCES campaign_steps(id) ON DELETE CASCADE,
                lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
                target_phone TEXT,
                target_account_id TEXT,
                status TEXT NOT NULL DEFAULT 'PENDING',
                error_message TEXT,
                scheduled_at TEXT NOT NULL,
                executed_at TEXT,
                created_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS lead_journey_states (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER NOT NULL UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
                current_stage TEXT NOT NULL DEFAULT 'DISCOVERY',
                active_campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
                last_inbound_at TEXT,
                last_outbound_at TEXT,
                ai_intent_tag TEXT,
                ai_qualification_score REAL,
                notes TEXT,
                updated_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS ai_evidence_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
                conversation_id INTEGER,
                action_type TEXT NOT NULL,
                evidence_source TEXT NOT NULL,
                evidence_data_json TEXT NOT NULL,
                confidence_score REAL NOT NULL,
                decision TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
-- @@
CREATE TABLE IF NOT EXISTS ai_action_proposals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
                conversation_id INTEGER,
                platform TEXT NOT NULL,
                proposed_content TEXT NOT NULL,
                reasoning TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING',
                reviewed_by TEXT,
                reviewed_at TEXT,
                created_at TEXT NOT NULL
            )
-- @@
CREATE INDEX IF NOT EXISTS idx_campaign_steps_order
             ON campaign_steps(campaign_id, step_order)
-- @@
CREATE INDEX IF NOT EXISTS idx_campaign_executions_status
             ON campaign_executions(status, scheduled_at)
-- @@
CREATE INDEX IF NOT EXISTS idx_campaign_executions_campaign_lead
             ON campaign_executions(campaign_id, lead_id)
-- @@
CREATE INDEX IF NOT EXISTS idx_campaign_executions_step_status
             ON campaign_executions(step_id, status)
-- @@
CREATE INDEX IF NOT EXISTS idx_lead_journey_lead
             ON lead_journey_states(lead_id)
-- @@
CREATE INDEX IF NOT EXISTS idx_ai_evidence_logs_lead
             ON ai_evidence_logs(lead_id)
-- @@
CREATE INDEX IF NOT EXISTS idx_ai_action_proposals_status
             ON ai_action_proposals(status, created_at)
-- @@
CREATE TABLE IF NOT EXISTS app_metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
-- @@
