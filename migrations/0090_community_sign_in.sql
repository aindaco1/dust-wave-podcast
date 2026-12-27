-- Opaque, explicitly paired identities only. The original logins stay independent.
CREATE TABLE community_links (
  subject TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL UNIQUE REFERENCES admin_users(id) ON DELETE CASCADE,
  linked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
ALTER TABLE admin_sessions ADD COLUMN community_subject TEXT;
ALTER TABLE admin_sessions ADD COLUMN community_reference TEXT;
CREATE INDEX admin_session_origin ON admin_sessions(community_subject)
  WHERE community_subject IS NOT NULL;

CREATE TRIGGER community_link_created AFTER INSERT ON community_links BEGIN
  INSERT INTO admin_audit_events(id,admin_user_id,action,target_type)
    VALUES(lower(hex(randomblob(16))),NEW.admin_user_id,'community_link','admin_user');
END;
CREATE TRIGGER community_link_removed AFTER DELETE ON community_links BEGIN
  UPDATE admin_sessions SET revoked_at=datetime('now')
    WHERE community_subject=OLD.subject AND revoked_at IS NULL;
  INSERT INTO admin_audit_events(id,admin_user_id,action,target_type)
    VALUES(lower(hex(randomblob(16))),(SELECT id FROM admin_users WHERE id=OLD.admin_user_id),'community_unlink','admin_user');
END;
CREATE TRIGGER community_link_invalidated AFTER UPDATE OF status,email_lookup_hash ON admin_users
WHEN NEW.status!='active' OR OLD.email_lookup_hash!=NEW.email_lookup_hash BEGIN
  DELETE FROM community_links WHERE admin_user_id=OLD.id;
END;
