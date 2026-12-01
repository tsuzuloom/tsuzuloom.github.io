-- 無料プランの作品数の上限（10作）を、データベース側でも守る
-- Supabase ダッシュボード → SQL Editor にこのファイルの中身を貼り付けて「Run」してください（1回だけでOK）。
--
-- ・止めるのは「作品が増えるとき」だけ（新しく作る／複製／読み込み／ゴミ箱から戻す）。
--   すでに10作より多く持っている人の作品は、消えたり開けなくなったりしません。
-- ・ゴミ箱にある作品（deleted_at が入っているもの）は数えません。
-- ・プレミアムの人（entitlements.premium = true で、期限が切れていない）は無制限。
-- ・上限の数を変えるときは、下の max_free と、App.jsx の PLAN.maxStories をそろえて変えてください。

create or replace function public.tl_enforce_story_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  max_free constant int := 10;
  is_premium boolean;
  active_count int;
begin
  -- 作品が増えない変更（ゴミ箱に入れる・本文の保存など）は何もしない
  if new.deleted_at is not null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.deleted_at is null then
    return new;
  end if;

  select exists (
    select 1 from public.entitlements e
    where e.user_id = new.user_id
      and e.premium
      and (e.expires_at is null or e.expires_at > now())
  ) into is_premium;
  if is_premium then
    return new;
  end if;

  -- 同じ人が同時に2つ作っても、すり抜けないようにする
  perform pg_advisory_xact_lock(hashtext('tl_story_limit:' || new.user_id::text));

  select count(*) into active_count
  from public.stories s
  where s.user_id = new.user_id
    and s.deleted_at is null
    and s.id <> new.id;

  if active_count >= max_free then
    raise exception 'story_limit: 無料プランで保存できる作品は%作までです', max_free
      using errcode = 'P0001', hint = 'story_limit';
  end if;

  return new;
end;
$$;

revoke all on function public.tl_enforce_story_limit() from public, anon, authenticated;

drop trigger if exists tl_story_limit on public.stories;
create trigger tl_story_limit
  before insert or update of deleted_at on public.stories
  for each row execute function public.tl_enforce_story_limit();
