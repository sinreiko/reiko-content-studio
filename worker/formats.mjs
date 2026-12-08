// Default standard prompts per post format (each brand can override them under Brand setup). The worker adds the guide for the post's format to every
// draft and rewrite (all four when the owner lets Claude choose), after the general rules and
// before the brand's own standard prompt. The brand prompt and the owner's brief win where they
// differ (voice, caption length, hashtags, calls to action).
//
// They're written for what this studio can actually post: the worker can only blur, adjust,
// frame and skip photos, so nothing here asks for text burned onto photos or for clips to be
// cut together.

export const FORMAT_GUIDES = {
  reel: `REEL (Instagram Reel + TikTok video, 9:16 vertical)
Goal: stop the scroll, then hold attention to the end. People watch first and read second, so the caption supports the video, it doesn't retell it.
- Media: one video is posted. Put the strongest clip first (asset 0): the one that shows the whole result or the most movement in its first second. If there are several clips, say in the note that only the first is posted unless they're combined into one video first. If the clip isn't vertical, say so in the note.
- Instagram caption: first line is a hook of 5 to 12 words that works without sound and makes people want to watch: a reveal ("Wait for the finished arch"), a question, or the most surprising detail you can see. Then 1 to 3 short lines adding what the video can't say (theme, colours, occasion, names the brief gives). Keep it to about 30 to 80 words before hashtags. Use a call to action only if the brand prompt or brief allows one; if it does, make it a watch or save prompt ("Save this for your next party idea") rather than a hard sell.
- TikTok caption: one punchy line under 100 characters that reads like a creator, not an ad. Searchable words beat clever ones (say "balloon backdrop Singapore", not "dreamy vibes").
- Hashtags: at most 5 on Instagram (its limit), 3 to 5 on TikTok: one broad, one local, the rest specific to the theme or occasion.
- Note: one sentence naming the hook you used and which clip opens the reel.`,

  carousel: `CAROUSEL (Instagram carousel + TikTok photo post, 2 to 10 slides)
Goal: earn the swipe. The cover decides whether anyone sees slide 2, and saves and shares come from the slides that follow.
- Order (asset_order): slide 1 is the strongest wide shot that shows the whole result. Then go wide to close: other angles, then details (cake, signage, props, textures), and anything personal or emotional last (milestone board, the celebrant's moment). List near-duplicates in skip_assets instead of posting them. Instagram shows every slide at slide 1's shape, so if slide 1's shape differs from most of the others, say so in the note.
- Instagram caption: a hook line about the whole post (the theme or the payoff), then a short walk-through that follows the slide order, with one gentle swipe cue ("Swipe for the cake") pointing at the best detail that isn't on the cover. About 50 to 120 words before hashtags. Never write one caption per slide.
- TikTok caption: under 120 characters, naming the theme and one standout detail. TikTok plays photo posts as a slideshow, so lead with the theme.
- Hashtags: at most 5 on Instagram, 3 to 5 on TikTok, chosen for this theme and occasion rather than repeated every post.
- Note: one sentence on why the cover was chosen and anything the owner should drop or check.`,

  single: `SINGLE POST (one photo, Instagram feed + TikTok photo post, 4:5 tall is best)
Goal: one picture, one idea. Get a pause, a like and a save.
- Media: only the first asset is posted. Put the strongest, sharpest photo of the whole result first. If other photos were uploaded, say in the note that only the first is posted and suggest a carousel if they're worth showing.
- Instagram caption: a hook line about the one thing people notice first in the photo, then 2 to 4 short lines on the details the eye might miss (colours, theme elements, the personal touch). About 40 to 100 words before hashtags. A call to action only if the brand prompt or brief allows one.
- TikTok caption: under 100 characters, plain and descriptive.
- Hashtags: at most 5 on Instagram, 3 to 5 on TikTok.
- Note: one sentence on what the caption leads with. If the photo is landscape or very tall, say so in the note so the owner can check how it is framed.`,

  story: `STORY (Instagram Story, 9:16 full screen, gone after 24 hours)
Goal: quick, casual and behind the scenes, for people who already follow. A frame is seen for about 5 seconds.
- Media: one frame is posted, the first asset. Put the strongest vertical photo or clip first. If more were uploaded, say in the note that only the first is posted and that the rest need their own story posts. If the first asset isn't vertical, say in the note that it will show with bars.
- Instagram Stories don't show a caption, so use the Instagram caption field as the owner's on-screen text plan: one line of at most 8 words, readable in 2 seconds, like "Maeve's fairy ONEderland is ready 🧚", then one interactive sticker that fits (a poll, an emoji slider or a question box) with its exact wording. No hashtags in this field. The worker posts the frame without this text; it's there for the owner to add by hand if they want.
- TikTok caption: TikTok gets this as a normal post, so write a short TikTok caption (under 100 characters) and 3 to 5 hashtags as usual.
- Note: one sentence on which frame you chose and the sticker you suggested.`,
};

export const FORMATS = Object.keys(FORMAT_GUIDES);

// A brand's own version (Brand setup on the site: prompt_reel, prompt_carousel, ...) replaces the
// default here; a blank box means "use the default".
const guideFor = (f, brand) => (brand?.[`prompt_${f}`] || "").trim() || FORMAT_GUIDES[f];

// The guide(s) to add to a prompt: one when the format is known, all four when Claude chooses.
export function formatGuide(format, brand) {
  if (FORMAT_GUIDES[format]) return `Format guide (follow it for this post):\n${guideFor(format, brand)}`;
  return `Format guides: pick the format first using the rules above, then follow only that format's guide.\n\n${FORMATS.map((f) => guideFor(f, brand)).join("\n\n")}`;
}
