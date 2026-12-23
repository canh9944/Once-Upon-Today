CREATE TABLE mailboxes (
 id TEXT PRIMARY KEY NOT NULL,
 email_address TEXT UNIQUE NOT NULL,
 access_token_hash TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled'))
);
CREATE TABLE emails (
 id TEXT PRIMARY KEY NOT NULL,
 mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL,
 sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL,
 text_body TEXT NOT NULL, html_body TEXT NOT NULL,
 received_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 UNIQUE(mailbox_id,message_id)
);
CREATE INDEX inbox ON emails(mailbox_id,received_at DESC,id DESC);
CREATE INDEX recipient ON emails(recipient);
CREATE INDEX received ON emails(received_at);
CREATE INDEX purge_mail ON emails(expires_at);
CREATE INDEX purge_boxes ON mailboxes(expires_at);
