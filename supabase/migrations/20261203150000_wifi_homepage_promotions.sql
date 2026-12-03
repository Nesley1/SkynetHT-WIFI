-- Private storage bucket for admin-managed homepage promotion artwork.
-- Uploads and signed downloads are handled only by the API using the service role.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'wifi-promotions',
  'wifi-promotions',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;
