// Shared draft generation logic (used by API route and cron)

import { getAdminClient } from '@/lib/supabase/server';
import { getAiProvider } from '@/services/ai';
import { buildBlogDraftForArticle } from './content';
import {
  createWordPressDraft,
  generateAndAttachFeaturedImage,
  getOrCreateWordPressCategory,
} from '@/services/wordpress/client';
import { postToX } from '@/services/social/x';
import { detectPillarCategories, type PillarCategory } from '@/services/editorial/pillars';
import {
  recordCategoryFailureAlert,
  recordImageFailureAlert,
  recordSocialFailureAlert,
  recordUnrecordedPostAlert,
  resolveSocialFailureAlerts,
} from '@/services/alerts';
import { createLogger } from '@/lib/logger';

const logger = createLogger('draft-generator');

function getPublicArticleUrl(slug: string): string {
  return `https://www.aiojisan.com/articles/${slug}`;
}

function getHashtags(categories: PillarCategory[]): string[] {
  const tags = new Set<string>(['#AIおじさん']);

  for (const category of categories) {
    if (category.slug === 'physical-ai') tags.add('#フィジカルAI');
    if (category.slug === 'ai-driven-development') tags.add('#AI駆動開発');
    if (category.slug === 'generative-ai-news') tags.add('#生成AI');
    if (category.slug === 'overseas-ai-business') tags.add('#AIビジネス');
  }

  return [...tags].slice(0, 4);
}

function formatXPost(text: string, url: string, hashtags: string[]): string {
  const withoutUrl = text
    .replace(url, '')
    .replace(/https:\/\/www\.aiojisan\.com\/articles\/\S+/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/#[^\s#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const tagLine = hashtags.join(' ');
  const suffix = `\n\n${url}\n${tagLine}`;
  const maxBodyLength = 280 - suffix.length;
  const body = withoutUrl.length > maxBodyLength
    ? `${withoutUrl.slice(0, Math.max(0, maxBodyLength - 1)).trim()}…`
    : withoutUrl;

  return `${body}${suffix}`.trim();
}

export async function generateDraftForArticle(
  articleId: string,
  options: { autoPublish?: boolean; publishDate?: string; skipSocial?: boolean } = {},
): Promise<{ wpPostId: number } | null> {
  const db = getAdminClient();
  const ai = getAiProvider();

  // Check if a draft already exists. This guard must FAIL CLOSED: when the
  // database is unreachable (in Aug 2026 the free tier hit its quota) a
  // discarded error made "read failed" look identical to "no draft exists",
  // so the hourly cron re-published the same article to WordPress four times.
  // Bail out rather than risk a duplicate live post.
  const { data: existing, error: existingError } = await db
    .from('article_actions')
    .select('id')
    .eq('article_id', articleId)
    .eq('action_type', 'generate_blog_draft')
    .maybeSingle();

  if (existingError) {
    logger.error('Duplicate-guard lookup failed, skipping to avoid a duplicate post', {
      articleId,
      error: existingError.message,
    });
    return null;
  }

  if (existing) {
    logger.info('Draft already exists, skipping', { articleId });
    return null;
  }

  // Second guard on the draft table itself: article_actions can be missing if a
  // previous run created the WordPress post but died before recording it.
  const { data: existingDraft, error: existingDraftError } = await db
    .from('generated_drafts')
    .select('id')
    .eq('article_id', articleId)
    .limit(1);

  if (existingDraftError) {
    logger.error('Draft-table guard lookup failed, skipping to avoid a duplicate post', {
      articleId,
      error: existingDraftError.message,
    });
    return null;
  }

  if (existingDraft && existingDraft.length > 0) {
    logger.info('Draft row already exists, skipping', { articleId });
    return null;
  }

  const { data: article, error } = await db
    .from('articles')
    .select('*, article_ai_insights(*)')
    .eq('id', articleId)
    .single();

  if (error || !article) {
    logger.warn('Article not found', { articleId });
    return null;
  }

  const insights = article.article_ai_insights;
  const { autoPublish = false, publishDate, skipSocial = false } = options;

  logger.info('Generating draft', { articleId, title: article.title, autoPublish });

  const { draft, styleChunksUsed } = await buildBlogDraftForArticle(article);

  const selectedTitle = draft.titleOptions[0];
  const wpStatus = autoPublish ? 'publish' : 'draft';
  const categoryIds: number[] = [];
  // Category lookups happen before the post exists, so failures are collected
  // here and alerted once the post id is known.
  const failedCategories: Array<{ slug: string; err: string }> = [];

  const pillarCategories = detectPillarCategories([
    article.title,
    article.canonical_url,
    insights?.short_summary,
    insights?.long_summary,
    ...(insights?.topics ?? []),
    ...(insights?.tags ?? []),
  ]);

  for (const category of pillarCategories) {
    try {
      const categoryId = await getOrCreateWordPressCategory(
        category.name,
        category.slug,
        category.description,
      );
      categoryIds.push(categoryId);
    } catch (categoryErr) {
      logger.warn('Pillar category assignment failed', {
        articleId,
        category: category.slug,
        err: String(categoryErr),
      });
      failedCategories.push({ slug: category.slug, err: String(categoryErr) });
    }
  }

  // Every pillar failed to resolve to a WordPress category id. Such a post cannot
  // be sectioned: it is absent from every section list and is mislabeled as the
  // first display pillar in the unfiltered list. Abort before creating the post —
  // no WordPress post and no Supabase row exist yet, so the article stays
  // unprocessed and is retried on a later run.
  if (categoryIds.length === 0) {
    throw new Error(
      `Pillar category resolution failed for all candidates (${pillarCategories
        .map(category => category.slug)
        .join(', ')}) on article ${articleId}; aborting publish to avoid an unsectionable post`,
    );
  }

  const { id: wpPostId } = await createWordPressDraft(
    selectedTitle,
    draft.body,
    insights?.short_summary ?? undefined,
    draft.slug,
    wpStatus,
    categoryIds,
    publishDate,
  );

  // The post is live now, so a category that failed above left it out of its
  // pillar listing on the public site — surface that rather than only logging.
  for (const failure of failedCategories) {
    await recordCategoryFailureAlert(wpPostId, failure.slug, failure.err);
  }

  // Generate and attach featured image for auto-published articles only
  if (autoPublish) {
    try {
      await generateAndAttachFeaturedImage(
        wpPostId,
        selectedTitle,
        insights?.short_summary ?? '',
        draft.slug,
        pillarCategories[0]?.slug,
      );
    } catch (imgErr) {
      logger.warn('Featured image generation failed, post already published without image', {
        articleId,
        wpPostId,
        err: String(imgErr),
      });
      await recordImageFailureAlert(wpPostId, draft.slug, String(imgErr));
    }

    if (!skipSocial) {
      try {
        const publicUrl = getPublicArticleUrl(draft.slug);
        const xPosts = await ai.generateXPosts({
          articleTitle: selectedTitle,
          articleUrl: publicUrl,
          shortSummary: insights?.short_summary ?? '',
          topics: insights?.topics ?? [],
        });
        const text = formatXPost(xPosts.direct, publicUrl, getHashtags(pillarCategories));
        const result = await postToX({ text, articleId, url: publicUrl });

        await db.from('generated_x_posts').insert({
          article_id: articleId,
          variant_label: 'direct',
          text,
          tone: result.tweeted ? '自動投稿済み' : '自動投稿スキップ',
        });

        // A post that actually went out proves the credentials work again, so
        // earlier failures are no longer anything to act on. Only `tweeted`
        // counts: a deliberate skip says nothing about whether X is reachable.
        if (result.tweeted) {
          await resolveSocialFailureAlerts();
        }
      } catch (xErr) {
        await recordSocialFailureAlert(wpPostId, String(xErr));
        logger.warn('X auto-post failed, post already published', {
          articleId,
          wpPostId,
          err: String(xErr),
        });
      }
    }
  }

  // The WordPress post is already live at this point, so a failed write here
  // leaves it unguarded: the next hourly run would see no draft on record and
  // publish the same article again. Surface the failure loudly instead of
  // discarding it — that silence is what produced four duplicate posts.
  const { error: draftInsertError } = await db.from('generated_drafts').insert({
    article_id: articleId,
    draft_title: selectedTitle,
    draft_outline: draft.outline,
    draft_body: draft.body,
    wordpress_post_id: wpPostId,
    status: autoPublish ? 'published' : 'sent_to_wordpress',
    generation_metadata: {
      titleOptions: draft.titleOptions,
      styleChunksUsed,
      model: draft.model,
      auto_generated: true,
      auto_published: autoPublish,
      backfilled: Boolean(publishDate),
      pillarCategories: pillarCategories.map(category => category.slug),
    },
  });

  const { error: actionInsertError } = await db.from('article_actions').insert({
    article_id: articleId,
    action_type: 'generate_blog_draft',
  });

  if (draftInsertError || actionInsertError) {
    const detail = [draftInsertError?.message, actionInsertError?.message].filter(Boolean).join(' / ');
    logger.error('WordPress post is live but could not be recorded — duplicate risk', {
      articleId,
      wpPostId,
      error: detail,
    });
    await recordUnrecordedPostAlert(articleId, wpPostId, detail);
  }

  logger.info('Draft processed', { articleId, wpPostId, title: selectedTitle, status: wpStatus });
  return { wpPostId };
}
