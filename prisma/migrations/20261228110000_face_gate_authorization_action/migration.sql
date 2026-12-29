-- Bind a one-time face identification proof to one explicit gate action.
-- Existing short-lived proofs are made unusable (`legacy`) rather than being
-- silently granted an action after the schema upgrade.
ALTER TABLE "face_gate_authorizations"
ADD COLUMN "action" VARCHAR(16) NOT NULL DEFAULT 'legacy';
