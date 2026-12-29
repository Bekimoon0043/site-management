-- Design collaboration roles (20261228000010_design_* and 20261228000030_messages_*):
--   architect   — design team: uploads and revises design documents, answers review comments
--   consultant  — client's consultant / engineer of record: reviews, comments, approves designs
--   supervisor  — consultant's site supervisor / resident engineer: reviews, comments, follows site issues
-- What each of them may open is controlled by the administrator (super admin) per project and per folder.
-- Enum values cannot be used in the transaction that adds them, so this file holds ONLY the enum change.
alter type public.app_role add value if not exists 'architect';
alter type public.app_role add value if not exists 'consultant';
alter type public.app_role add value if not exists 'supervisor';
