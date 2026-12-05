using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.BandersnatchChoice.Api
{
    /// <summary>
    /// API controller serving metadata, config, assets, diagnostics,
    /// item detection, and chapter-mark generation.
    /// </summary>
    [ApiController]
    [Route("BandersnatchChoice")]
    public class ChoiceController : ControllerBase
    {
        private readonly ILogger<ChoiceController> _logger;
        private readonly ILibraryManager _libraryManager;
        private readonly IChapterManager _chapterManager;
        private readonly IUserManager _userManager;

        // Full interactive cut: ~5h 12m 14s
        private const long BandersnatchDurationMs      = 18_734_000;
        private const long DurationToleranceMs         = 1_800_000; // ±30 min with title/path match
        private const long ExactDurationToleranceMs    = 180_000;   // ±3 min duration-only fallback (localized title)

        public ChoiceController(
            ILogger<ChoiceController> logger,
            ILibraryManager libraryManager,
            IChapterManager chapterManager,
            IUserManager userManager)
        {
            _logger         = logger;
            _libraryManager = libraryManager;
            _chapterManager = chapterManager;
            _userManager    = userManager;
        }

        // ── GET /BandersnatchChoice/Metadata ────────────────────────────────

        [HttpGet("Metadata")]
        [AllowAnonymous]
        [Produces("application/json")]
        public ActionResult GetMetadata()
            => ServeEmbeddedResource(
                "Jellyfin.Plugin.BandersnatchChoice.Web.bandersnatch-metadata.json",
                "application/json");

        // ── GET /BandersnatchChoice/Config ───────────────────────────────────

        [HttpGet("Config")]
        [AllowAnonymous]
        [Produces("application/json")]
        public ActionResult GetConfig()
        {
            SetNoCacheHeaders();
            var config = BandersnatchChoicePlugin.Instance?.Configuration;
            return Content(JsonSerializer.Serialize(new
            {
                enabled              = config?.Enabled              ?? true,
                leadInSeconds        = config?.LeadInSeconds        ?? 10,
                autoDetect           = config?.AutoDetect           ?? true,
                manualItemId         = config?.ManualItemId,
                selectedItemIds      = config?.SelectedItemIds      ?? new List<string>(),
                excludedItemIds      = config?.ExcludedItemIds      ?? new List<string>(),
                useExplicitSelection = config?.UseExplicitSelection ?? false
            }), "application/json");
        }

        // ── GET /BandersnatchChoice/Assets/{filename} ────────────────────────

        [HttpGet("Assets/{filename}")]
        [AllowAnonymous]
        public ActionResult GetAsset([FromRoute] string filename)
        {
            if (filename != "bandersnatch.js" && filename != "bandersnatch.css")
                return NotFound();

            return ServeEmbeddedResource(
                $"Jellyfin.Plugin.BandersnatchChoice.Web.{filename}",
                filename.EndsWith(".js", StringComparison.OrdinalIgnoreCase)
                    ? "application/javascript" : "text/css");
        }

        // ── GET /BandersnatchChoice/DetectItem ───────────────────────────────
        // Searches the Jellyfin library for possible Bandersnatch items.
        // Returns ranked candidates (closest match marked isBestMatch) plus top resolution info.

        [HttpGet("DetectItem")]
        [Authorize(Policy = "RequiresElevation")]
        [Produces("application/json")]
        public ActionResult DetectItem(
            [FromQuery] string? manualId,
            [FromQuery] bool? autoDetect,
            [FromQuery] string? search)
        {
            try
            {
                SetNoCacheHeaders();
                var config = BandersnatchChoicePlugin.Instance?.Configuration;
                var explicitId = !string.IsNullOrWhiteSpace(manualId)
                    ? manualId.Trim()
                    : config?.ManualItemId?.Trim();
                var allowAuto = autoDetect ?? config?.AutoDetect ?? true;
                var configuredIds = GetConfiguredItemIds(config, explicitId);

                var candidates = DiscoverCandidateItems(configuredIds, search, out var scannedVideos, out var scanWarning);
                var bestCandidate = candidates.FirstOrDefault(c => c.IsBestMatch);

                BaseItem? item = null;
                var source = "none";
                var manualNotFound = false;

                if (!string.IsNullOrWhiteSpace(explicitId))
                {
                    if (Guid.TryParse(explicitId, out var explicitGuid))
                    {
                        item = InvokeGetItemById(explicitGuid);
                        if (item != null) source = "manual";
                    }
                    if (item == null) manualNotFound = true;
                }

                if (item == null && config?.SelectedItemIds != null)
                {
                    foreach (var raw in config.SelectedItemIds)
                    {
                        if (!string.IsNullOrWhiteSpace(raw) && Guid.TryParse(raw.Trim(), out var selGuid))
                        {
                            item = InvokeGetItemById(selGuid);
                            if (item != null)
                            {
                                source = "selected";
                                break;
                            }
                        }
                    }
                }

                if (item == null && bestCandidate != null && allowAuto && string.IsNullOrWhiteSpace(explicitId))
                {
                    item = bestCandidate.Item;
                    source = "auto";
                }

                var candidateDtos = candidates.Select(c => new
                {
                    itemId       = c.Item.Id.ToString("N"),
                    name         = c.Item.Name ?? "Unnamed",
                    type         = c.Item.GetType().Name,
                    durationMs   = c.DurationMs,
                    durationText = FormatDuration(c.DurationMs),
                    path         = c.Item.Path,
                    fileName     = string.IsNullOrWhiteSpace(c.Item.Path) ? null : Path.GetFileName(c.Item.Path),
                    matchReason  = c.MatchReason,
                    score        = c.NaturalScore,
                    isBestMatch  = c.IsBestMatch
                }).ToList();

                if (item == null)
                {
                    _logger.LogInformation(
                        "[BandersnatchChoice] DetectItem found=false (explicitId={ExplicitId}, allowAuto={AllowAuto}, scannedVideos={Count}, candidates={Candidates}, warning={Warning})",
                        explicitId, allowAuto, scannedVideos, candidateDtos.Count, scanWarning);
                    return Ok(new
                    {
                        found          = false,
                        manualNotFound,
                        autoDetectOn   = allowAuto,
                        scannedVideos,
                        scanWarning,
                        candidates     = candidateDtos
                    });
                }

                return Ok(new
                {
                    found         = true,
                    itemId        = item.Id.ToString("N"),
                    name          = item.Name,
                    source,
                    scannedVideos,
                    scanWarning,
                    candidates    = candidateDtos
                });
            }
            catch (Exception ex)
            {
                var root = ex.GetBaseException();
                _logger.LogError(root, "[BandersnatchChoice] DetectItem error");
                return StatusCode(500, root.GetType().Name + ": " + root.Message);
            }
        }

        // ── POST /BandersnatchChoice/GenerateChapters[?itemId=...&itemIds=...]
        // Writes the Bandersnatch segment map as Jellyfin chapter markers to all selected items.

        [HttpPost("GenerateChapters")]
        [Authorize(Policy = "RequiresElevation")]
        public ActionResult GenerateChapters([FromQuery] string? itemId, [FromQuery] string? itemIds)
        {
            try
            {
                SetNoCacheHeaders();
                var config = BandersnatchChoicePlugin.Instance?.Configuration;
                var targetItems = ResolveChapterTargets(itemIds, itemId, config);

                if (targetItems.Count == 0)
                {
                    return NotFound(
                        "Could not find any Bandersnatch item. " +
                        "Select one or more items in plugin settings or set a Manual Item ID.");
                }

                // Load embedded metadata once
                var metadataJson = GetEmbeddedResourceText(
                    "Jellyfin.Plugin.BandersnatchChoice.Web.bandersnatch-metadata.json");
                if (metadataJson == null)
                    return StatusCode(500, "Could not load embedded segment metadata.");

                var metadata = JsonSerializer.Deserialize<MetadataDoc>(metadataJson,
                    new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                if (metadata?.Segments == null || metadata.Segments.Count == 0)
                    return StatusCode(500, "Segment metadata is empty.");

                var chapters = metadata.Segments
                    .Select(kvp => new ChapterInfo
                    {
                        StartPositionTicks = kvp.Value.StartMs * 10_000L,
                        Name = kvp.Key   // e.g. "1A", "3M", "SS17"
                    })
                    .OrderBy(c => c.StartPositionTicks)
                    .ToList();

                foreach (var target in targetItems)
                {
                    _logger.LogInformation(
                        "[BandersnatchChoice] Generating {Count} chapter marks for '{Name}' ({Id})",
                        chapters.Count, target.Name, target.Id);
                    InvokeSaveChapters(target, chapters);
                }

                var primary = targetItems[0];
                return Ok(new
                {
                    success         = true,
                    itemId          = primary.Id.ToString("N"),
                    itemName        = targetItems.Count == 1
                        ? primary.Name
                        : string.Join(", ", targetItems.Select(t => t.Name)),
                    itemsUpdated    = targetItems.Select(t => new { itemId = t.Id.ToString("N"), name = t.Name }).ToList(),
                    chaptersWritten = chapters.Count
                });
            }
            catch (Exception ex)
            {
                var root = ex.GetBaseException();
                _logger.LogError(root, "[BandersnatchChoice] GenerateChapters error");
                return StatusCode(500, root.GetType().Name + ": " + root.Message);
            }
        }

        // ── GET / POST / DELETE /BandersnatchChoice/Progress ────────────────
        // Persists Bandersnatch timeline/choices history strictly per Jellyfin user + item.

        [HttpGet("Progress")]
        [Authorize]
        [Produces("application/json")]
        public ActionResult GetProgress([FromQuery] string itemId, [FromQuery] string? userId)
        {
            SetNoCacheHeaders();
            var path = GetUserProgressFilePath(itemId, userId);
            if (path == null)
                return BadRequest("Valid user and itemId are required.");

            if (!System.IO.File.Exists(path))
                return Ok(new { found = false });

            try
            {
                var json = System.IO.File.ReadAllText(path);
                using var doc = JsonDocument.Parse(json);
                return Ok(new { found = true, state = doc.RootElement.Clone() });
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[BandersnatchChoice] Failed reading progress file {Path}", path);
                return Ok(new { found = false });
            }
        }

        [HttpPost("Progress")]
        [Authorize]
        [Produces("application/json")]
        public ActionResult SaveProgress(
            [FromQuery] string itemId,
            [FromQuery] string? userId,
            [FromBody] JsonElement state)
        {
            SetNoCacheHeaders();
            var path = GetUserProgressFilePath(itemId, userId);
            if (path == null)
                return BadRequest("Valid user and itemId are required.");

            try
            {
                var dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir))
                    Directory.CreateDirectory(dir);

                var tmp = path + ".tmp";
                System.IO.File.WriteAllText(tmp, state.GetRawText());
                System.IO.File.Move(tmp, path, overwrite: true);
                return Ok(new { saved = true });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[BandersnatchChoice] Failed saving progress file {Path}", path);
                return StatusCode(500, ex.Message);
            }
        }

        [HttpDelete("Progress")]
        [Authorize]
        public ActionResult ResetProgress([FromQuery] string itemId, [FromQuery] string? userId)
        {
            SetNoCacheHeaders();
            var path = GetUserProgressFilePath(itemId, userId);
            if (path == null)
                return BadRequest("Valid user and itemId are required.");

            if (System.IO.File.Exists(path))
                System.IO.File.Delete(path);

            return Ok(new { reset = true });
        }

        // ── POST /BandersnatchChoice/ClearCache ──────────────────────────────
        // Rotates asset cache-buster tags in Jellyfin's index.html and clears saved server progress.

        [HttpPost("ClearCache")]
        [Authorize(Policy = "RequiresElevation")]
        public ActionResult ClearCache()
        {
            try
            {
                SetNoCacheHeaders();
                var plugin = BandersnatchChoicePlugin.Instance;
                if (plugin == null)
                    return StatusCode(500, "Plugin instance unavailable.");

                var deletedStateFiles = 0;
                if (Directory.Exists(plugin.StateDirectory))
                {
                    foreach (var file in Directory.EnumerateFiles(plugin.StateDirectory, "*.json"))
                    {
                        try
                        {
                            System.IO.File.Delete(file);
                            deletedStateFiles++;
                        }
                        catch { /* best effort */ }
                    }
                }

                var (updated, cacheTag, indexPath, error) = plugin.RefreshWebAssets(forceNewTag: true);
                return Ok(new
                {
                    success = error == null,
                    updated,
                    cacheTag,
                    indexPath,
                    deletedStateFiles,
                    error
                });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[BandersnatchChoice] ClearCache error");
                return StatusCode(500, ex.Message);
            }
        }

        private string? GetUserProgressFilePath(string? itemId, string? fallbackUserId)
        {
            var plugin = BandersnatchChoicePlugin.Instance;
            if (plugin == null) return null;

            if (string.IsNullOrWhiteSpace(itemId) || !Guid.TryParse(itemId.Trim(), out var itemGuid))
                return null;

            var userGuid = ResolveAuthenticatedUserId(fallbackUserId);
            if (userGuid == null)
                return null;

            return Path.Combine(plugin.StateDirectory, $"{userGuid.Value:N}_{itemGuid:N}.json");
        }

        private Guid? ResolveAuthenticatedUserId(string? fallbackUserId)
        {
            var claimVal = User.FindFirst("Jellyfin-UserId")?.Value
                ?? User.FindFirst(ClaimTypes.NameIdentifier)?.Value
                ?? User.FindFirst("sub")?.Value;
            if (Guid.TryParse(claimVal, out var claimGuid) && claimGuid != Guid.Empty)
                return claimGuid;

            if (!string.IsNullOrWhiteSpace(fallbackUserId)
                && Guid.TryParse(fallbackUserId.Trim(), out var qGuid)
                && qGuid != Guid.Empty
                && InvokeUserExists(qGuid))
            {
                return qGuid;
            }

            return null;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private bool InvokeUserExists(Guid userId)
        {
            foreach (var t in new[] { _userManager.GetType(), typeof(IUserManager) })
            {
                var method = t.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                    .FirstOrDefault(m =>
                        m.Name == "GetUserById" &&
                        !m.IsGenericMethodDefinition &&
                        m.GetParameters() is { Length: 1 } p &&
                        p[0].ParameterType == typeof(Guid));
                if (method != null)
                    return method.Invoke(_userManager, new object[] { userId }) != null;
            }
            return false;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private BaseItem? InvokeGetItemById(Guid id)
        {
            if (id == Guid.Empty) return null;
            foreach (var t in new[] { _libraryManager.GetType(), typeof(ILibraryManager) })
            {
                var method = t.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                    .FirstOrDefault(m =>
                        m.Name == "GetItemById" &&
                        !m.IsGenericMethodDefinition &&
                        m.GetParameters() is { Length: 1 } p &&
                        p[0].ParameterType == typeof(Guid));
                if (method != null)
                    return method.Invoke(_libraryManager, new object[] { id }) as BaseItem;
            }
            return null;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private object? InvokeRawGetItemList(InternalItemsQuery query)
        {
            foreach (var t in new[] { _libraryManager.GetType(), typeof(ILibraryManager) })
            {
                var oneArg = t.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                    .FirstOrDefault(m =>
                        m.Name == "GetItemList" &&
                        !m.IsGenericMethodDefinition &&
                        m.GetParameters() is { Length: 1 } p &&
                        p[0].ParameterType == typeof(InternalItemsQuery));
                if (oneArg != null)
                    return oneArg.Invoke(_libraryManager, new object[] { query });

                var twoArg = t.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                    .FirstOrDefault(m =>
                        m.Name == "GetItemList" &&
                        !m.IsGenericMethodDefinition &&
                        m.GetParameters() is { Length: 2 } p &&
                        p[0].ParameterType == typeof(InternalItemsQuery) &&
                        p[1].ParameterType == typeof(bool));
                if (twoArg != null)
                    return twoArg.Invoke(_libraryManager, new object[] { query, true });
            }
            return null;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private void TryCollectVideosFromQuery(
            InternalItemsQuery query,
            Dictionary<Guid, BaseItem> collected,
            List<string> warnings)
        {
            try
            {
                var rawResult = InvokeRawGetItemList(query);
                if (rawResult is not IEnumerable enumerable) return;

                foreach (var obj in enumerable)
                {
                    if (obj is not BaseItem item) continue;
                    if (IsVirtualItemSafe(item)) continue;
                    if (IsVideoItemSafe(item))
                        collected[item.Id] = item;
                }
            }
            catch (Exception ex)
            {
                var root = ex.GetBaseException();
                warnings.Add(root.Message);
                _logger.LogWarning(root, "[BandersnatchChoice] Library query partial error: {Message}", root.Message);
            }
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private List<BaseItem> InvokeGetAllVideos(string? search, out string? scanWarning)
        {
            var collected = new Dictionary<Guid, BaseItem>();
            var warnings = new List<string>();

            // Query strictly by known playable video BaseItemKind types so Jellyfin EF Core never attempts
            // to deserialize unrelated/orphaned unknown plugin item types in the database.
            foreach (var kind in new[] { BaseItemKind.Movie, BaseItemKind.Episode, BaseItemKind.Video, BaseItemKind.MusicVideo })
            {
                TryCollectVideosFromQuery(new InternalItemsQuery
                {
                    Recursive = true,
                    IncludeItemTypes = new[] { kind }
                }, collected, warnings);
            }

            // If a typed query failed or returned nothing, try targeted search queries as a safe fallback
            if (!string.IsNullOrWhiteSpace(search))
            {
                foreach (var kind in new[] { BaseItemKind.Movie, BaseItemKind.Episode, BaseItemKind.Video })
                {
                    TryCollectVideosFromQuery(new InternalItemsQuery
                    {
                        Recursive = true,
                        SearchTerm = search.Trim(),
                        IncludeItemTypes = new[] { kind }
                    }, collected, warnings);
                }
            }
            else if (collected.Count == 0)
            {
                TryCollectVideosFromQuery(new InternalItemsQuery
                {
                    Recursive = true,
                    SearchTerm = "Bandersnatch",
                    IncludeItemTypes = new[] { BaseItemKind.Movie, BaseItemKind.Episode, BaseItemKind.Video }
                }, collected, warnings);
            }

            scanWarning = collected.Count == 0 && warnings.Count > 0
                ? string.Join("; ", warnings.Distinct())
                : null;
            return collected.Values.ToList();
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static bool IsVirtualItemSafe(BaseItem item)
        {
            return (item.GetType().GetProperty("IsVirtualItem")?.GetValue(item) as bool?) == true;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static bool IsVideoItemSafe(BaseItem item)
        {
            if (item is Video) return true;
            var mediaType = item.GetType().GetProperty("MediaType")?.GetValue(item)?.ToString();
            return string.Equals(mediaType, "Video", StringComparison.OrdinalIgnoreCase);
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static string GetOriginalTitleSafe(BaseItem item)
        {
            return item.GetType().GetProperty("OriginalTitle")?.GetValue(item) as string ?? string.Empty;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private void InvokeSaveChapters(BaseItem target, IReadOnlyList<ChapterInfo> chapters)
        {
            var candidateTypes = new[] { _chapterManager.GetType(), typeof(IChapterManager) };
            var methods = candidateTypes
                .SelectMany(t => t.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                .Where(m => m.Name == "SaveChapters" || m.Name == "SaveChaptersAsync")
                .ToList();

            foreach (var m in methods.OrderByDescending(m =>
                m.GetParameters().FirstOrDefault()?.ParameterType == typeof(BaseItem)))
            {
                var ps = m.GetParameters();
                if (ps.Length < 2 || ps.Length > 3) continue;

                object? firstArg;
                if (ps[0].ParameterType.IsInstanceOfType(target))
                    firstArg = target;
                else if (ps[0].ParameterType == typeof(Guid))
                    firstArg = target.Id;
                else
                    continue;

                if (!ps[1].ParameterType.IsAssignableFrom(chapters.GetType()))
                    continue;

                object?[] args;
                if (ps.Length == 2)
                {
                    args = new object?[] { firstArg, chapters };
                }
                else if (ps[2].ParameterType == typeof(CancellationToken))
                {
                    args = new object?[] { firstArg, chapters, CancellationToken.None };
                }
                else
                {
                    continue;
                }

                var res = m.Invoke(_chapterManager, args);
                if (res is Task task)
                    task.GetAwaiter().GetResult();
                return;
            }

            throw new MissingMethodException("No compatible IChapterManager.SaveChapters overload found.");
        }

        private static bool MatchesToken(BaseItem item, string token)
        {
            return (item.Name ?? string.Empty).Contains(token, StringComparison.OrdinalIgnoreCase)
                || GetOriginalTitleSafe(item).Contains(token, StringComparison.OrdinalIgnoreCase)
                || (item.Path ?? string.Empty).Contains(token, StringComparison.OrdinalIgnoreCase)
                || item.Id.ToString("N").Contains(token, StringComparison.OrdinalIgnoreCase)
                || item.Id.ToString("D").Contains(token, StringComparison.OrdinalIgnoreCase);
        }

        private static bool MatchesSearch(BaseItem item, string? search)
        {
            if (string.IsNullOrWhiteSpace(search))
                return false;

            // Every word entered by the user must appear anywhere in title, original title, path, or ID
            // regardless of word order, position, or separator characters.
            var tokens = search.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            return tokens.Length > 0 && tokens.All(token => MatchesToken(item, token));
        }

        private static string FormatDuration(long durationMs)
        {
            if (durationMs <= 0)
                return "Unknown length";

            var totalMinutes = (int)Math.Round(durationMs / 60_000.0);
            var hours = totalMinutes / 60;
            var minutes = totalMinutes % 60;
            return hours > 0 ? $"{hours}h {minutes}m" : $"{minutes}m";
        }

        private static HashSet<Guid> GetConfiguredItemIds(PluginConfiguration? config, string? explicitId)
        {
            var ids = new HashSet<Guid>();
            if (!string.IsNullOrWhiteSpace(explicitId) && Guid.TryParse(explicitId, out var explicitGuid))
                ids.Add(explicitGuid);

            if (config?.SelectedItemIds != null)
            {
                foreach (var raw in config.SelectedItemIds)
                {
                    if (!string.IsNullOrWhiteSpace(raw) && Guid.TryParse(raw.Trim(), out var parsed))
                        ids.Add(parsed);
                }
            }

            if (config?.ExcludedItemIds != null)
            {
                foreach (var raw in config.ExcludedItemIds)
                {
                    if (!string.IsNullOrWhiteSpace(raw) && Guid.TryParse(raw.Trim(), out var parsed))
                        ids.Add(parsed);
                }
            }

            if (!string.IsNullOrWhiteSpace(config?.ManualItemId) && Guid.TryParse(config.ManualItemId.Trim(), out var manualGuid))
                ids.Add(manualGuid);

            return ids;
        }

        private sealed class CandidateInfo
        {
            public required BaseItem Item { get; init; }
            public long DurationMs { get; init; }
            public long DurationDiff { get; init; }
            public int NaturalScore { get; init; }
            public bool IsConfigured { get; init; }
            public required string MatchReason { get; init; }
            public bool IsBestMatch { get; set; }
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private List<CandidateInfo> DiscoverCandidateItems(
            HashSet<Guid> configuredIds,
            string? search,
            out int scannedVideos,
            out string? scanWarning)
        {
            var videoItems = InvokeGetAllVideos(search, out scanWarning);
            scannedVideos = videoItems.Count;

            // Ensure configured items exist in the pool even if outside Video query
            var poolById = new Dictionary<Guid, BaseItem>();
            foreach (var v in videoItems)
                poolById[v.Id] = v;

            foreach (var id in configuredIds)
            {
                if (!poolById.ContainsKey(id))
                {
                    var item = InvokeGetItemById(id);
                    if (item != null)
                        poolById[item.Id] = item;
                }
            }

            var hasSearch = !string.IsNullOrWhiteSpace(search);
            var scored = new List<CandidateInfo>(poolById.Count);

            foreach (var item in poolById.Values)
            {
                var durMs = (item.RunTimeTicks ?? 0) / 10_000L;
                var diff = durMs > 0 ? Math.Abs(durMs - BandersnatchDurationMs) : long.MaxValue;
                var hasBandersnatch = MatchesToken(item, "Bandersnatch");
                var hasBlackMirror = MatchesToken(item, "Black") && MatchesToken(item, "Mirror");
                var matchesSearch = MatchesSearch(item, search);
                var isConfigured = configuredIds.Contains(item.Id);

                int naturalScore = 0;
                string reason = "Library video";

                if (hasBandersnatch && durMs > 0 && diff <= DurationToleranceMs)
                {
                    naturalScore = 500;
                    reason = "Title/path + ~5h 12m";
                }
                else if (durMs > 0 && diff <= ExactDurationToleranceMs)
                {
                    naturalScore = 450;
                    reason = "Exact ~5h 12m duration";
                }
                else if (hasBandersnatch && durMs == 0)
                {
                    naturalScore = 400;
                    reason = "Title/path match (runtime pending)";
                }
                else if (hasBandersnatch)
                {
                    naturalScore = 350;
                    reason = "Title/path match";
                }
                else if ((hasBlackMirror && durMs >= 5_400_000) || (durMs > 0 && diff <= 2_700_000))
                {
                    naturalScore = 250;
                    reason = "Black Mirror / ~5h 12m candidate";
                }
                else if (hasBlackMirror)
                {
                    naturalScore = 200;
                    reason = "Black Mirror match";
                }
                else if (durMs >= 7_200_000)
                {
                    naturalScore = 150;
                    reason = "Long video (2h+)";
                }
                else if (matchesSearch)
                {
                    naturalScore = 100;
                    reason = "Search match";
                }
                else if (isConfigured)
                {
                    reason = "Saved selection";
                }

                if (hasSearch && !matchesSearch)
                    continue;

                scored.Add(new CandidateInfo
                {
                    Item         = item,
                    DurationMs   = durMs,
                    DurationDiff = diff,
                    NaturalScore = naturalScore,
                    IsConfigured = isConfigured,
                    MatchReason  = reason
                });
            }

            List<CandidateInfo> results;
            if (hasSearch)
            {
                results = scored
                    .OrderByDescending(c => c.NaturalScore)
                    .ThenByDescending(c => c.IsConfigured)
                    .ThenBy(c => c.DurationDiff)
                    .ThenByDescending(c => c.DurationMs)
                    .ThenBy(c => c.Item.Name)
                    .Take(25)
                    .ToList();
            }
            else
            {
                var strongAndSaved = scored
                    .Where(c => c.NaturalScore > 0 || c.IsConfigured)
                    .OrderByDescending(c => c.NaturalScore)
                    .ThenByDescending(c => c.IsConfigured)
                    .ThenBy(c => c.DurationDiff)
                    .ThenByDescending(c => c.DurationMs)
                    .ThenBy(c => c.Item.Name)
                    .Take(25)
                    .ToList();

                results = strongAndSaved;

                // Ensure the user still sees library options if fewer than 8 plausible candidates matched
                if (results.Count < 8)
                {
                    var existing = new HashSet<Guid>(results.Select(r => r.Item.Id));
                    var fallbacks = scored
                        .Where(c => !existing.Contains(c.Item.Id))
                        .OrderByDescending(c => c.DurationMs)
                        .ThenBy(c => c.Item.Name)
                        .Take(8 - results.Count);
                    results.AddRange(fallbacks);
                }
            }

            if (results.Count > 0 && results[0].NaturalScore >= 200)
                results[0].IsBestMatch = true;

            return results;
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private List<BaseItem> ResolveChapterTargets(
            string? itemIdsParam,
            string? itemIdParam,
            PluginConfiguration? config)
        {
            var targets = new List<BaseItem>();
            var seen = new HashSet<Guid>();

            void AddByIdString(string? raw)
            {
                if (string.IsNullOrWhiteSpace(raw)) return;
                foreach (var part in raw.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (Guid.TryParse(part, out var guid) && seen.Add(guid))
                    {
                        var found = InvokeGetItemById(guid);
                        if (found != null) targets.Add(found);
                    }
                }
            }

            if (!string.IsNullOrWhiteSpace(itemIdsParam))
            {
                AddByIdString(itemIdsParam);
            }
            else if (!string.IsNullOrWhiteSpace(itemIdParam))
            {
                AddByIdString(itemIdParam);
            }
            else
            {
                if (config?.SelectedItemIds != null)
                {
                    foreach (var id in config.SelectedItemIds)
                        AddByIdString(id);
                }
                AddByIdString(config?.ManualItemId);
            }

            if (targets.Count > 0)
                return targets;

            var autoItem = ResolveBandersnatchItem(null, null, allowAuto: true, out _, out _, out _);
            if (autoItem != null)
                targets.Add(autoItem);

            return targets;
        }

        private BaseItem? ResolveBandersnatchItem(
            string? explicitId,
            IEnumerable<string>? selectedIds,
            bool allowAuto,
            out string source,
            out bool manualNotFound,
            out int scannedVideos)
        {
            source = "none";
            manualNotFound = false;
            scannedVideos = 0;

            if (!string.IsNullOrWhiteSpace(explicitId))
            {
                if (Guid.TryParse(explicitId, out var guid))
                {
                    var manualItem = InvokeGetItemById(guid);
                    if (manualItem != null)
                    {
                        source = "manual";
                        return manualItem;
                    }
                }

                manualNotFound = true;
                return null;
            }

            if (selectedIds != null)
            {
                foreach (var raw in selectedIds)
                {
                    if (!string.IsNullOrWhiteSpace(raw) && Guid.TryParse(raw.Trim(), out var selGuid))
                    {
                        var selectedItem = InvokeGetItemById(selGuid);
                        if (selectedItem != null)
                        {
                            source = "selected";
                            return selectedItem;
                        }
                    }
                }
            }

            if (!allowAuto)
                return null;

            var candidates = DiscoverCandidateItems(new HashSet<Guid>(), null, out scannedVideos, out _);
            var best = candidates.FirstOrDefault(c => c.IsBestMatch);
            if (best != null)
            {
                source = "auto";
                return best.Item;
            }

            return null;
        }

        // ── GET /BandersnatchChoice/Status ───────────────────────────────────

        [HttpGet("Status")]
        [AllowAnonymous]
        [Produces("application/json")]
        public ActionResult GetStatus()
        {
            var assembly      = Assembly.GetExecutingAssembly();
            var resourceNames = assembly.GetManifestResourceNames();
            var config        = BandersnatchChoicePlugin.Instance?.Configuration;

            string? injectedInto = null;
            foreach (var p in new[]
            {
                @"C:\Program Files\Jellyfin\Server\jellyfin-web\index.html",
                "/usr/share/jellyfin/web/index.html",
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "jellyfin-web", "index.html"),
            })
            {
                try
                {
                    if (System.IO.File.Exists(p) &&
                        System.IO.File.ReadAllText(p)
                            .Contains("bandersnatch.js", StringComparison.OrdinalIgnoreCase))
                    {
                        injectedInto = p; break;
                    }
                }
                catch { }
            }

            return Content(JsonSerializer.Serialize(new
            {
                plugin            = "Bandersnatch Interactive",
                version           = assembly.GetName().Version?.ToString(),
                jellyfinCore      = typeof(ILibraryManager).Assembly.GetName().Version?.ToString(),
                pluginLoaded      = BandersnatchChoicePlugin.Instance != null,
                scriptInjected    = injectedInto != null,
                injectedInto,
                embeddedResources = resourceNames,
                config            = config == null ? null : new
                {
                    config.Enabled,
                    config.LeadInSeconds,
                    config.AutoDetect,
                    config.ManualItemId,
                    config.SelectedItemIds,
                    config.ExcludedItemIds,
                    config.UseExplicitSelection
                }
            }, new JsonSerializerOptions { WriteIndented = true }), "application/json");
        }

        // ── Helpers ──────────────────────────────────────────────────────────

        private ActionResult ServeEmbeddedResource(string resourceName, string contentType)
        {
            SetNoCacheHeaders();
            var text = GetEmbeddedResourceText(resourceName);
            if (text == null)
            {
                _logger.LogWarning(
                    "[BandersnatchChoice] Resource not found: {Resource}. Available: {Available}",
                    resourceName,
                    string.Join(", ", Assembly.GetExecutingAssembly().GetManifestResourceNames()));
                return NotFound($"Resource '{resourceName}' not found.");
            }

            return Content(text, contentType);
        }

        private void SetNoCacheHeaders()
        {
            Response.Headers.CacheControl = "no-store, no-cache, must-revalidate";
            Response.Headers.Pragma       = "no-cache";
            Response.Headers.Expires      = "0";
        }

        private static string? GetEmbeddedResourceText(string resourceName)
        {
            try
            {
                using var stream = Assembly.GetExecutingAssembly()
                    .GetManifestResourceStream(resourceName);
                if (stream == null) return null;
                using var reader = new StreamReader(stream);
                return reader.ReadToEnd();
            }
            catch { return null; }
        }

        // ── Private DTOs ─────────────────────────────────────────────────────

        private sealed record SegmentDto(
            [property: JsonPropertyName("startMs")] long StartMs,
            [property: JsonPropertyName("endMs")]   long EndMs
        );

        private sealed record MetadataDoc(
            [property: JsonPropertyName("segments")] Dictionary<string, SegmentDto>? Segments
        );
    }
}
