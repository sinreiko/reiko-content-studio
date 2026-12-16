-- Content Studio, step 6: no per-file size cap on the media bucket.
-- Uploads are then limited only by the project's global file size limit
-- (Storage -> Settings): 50 MB on the Free plan, up to 500 GB on Pro.
update storage.buckets set file_size_limit = null where id = 'media';
