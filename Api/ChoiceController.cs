using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Serialization;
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

        // Full interactive cut: ~5h 12m 14s (±30 min tolerance for re-encodes/frame rates)
        private const long BandersnatchDurationMs = 18_734_000;
        private const long DurationToleranceMs    = 1_800_000;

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
                enabled       = config?.Enabled       ?? true,
                leadInSeconds = config?.LeadInSeconds ?? 10,
                autoDetect    = config?.AutoDetect    ?? true,
                manualItemId  = config?.ManualItemId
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
        // Searches the Jellyfin library for the Bandersnatch interactive cut.
        // Supports live ?manualId=... and ?autoDetect=... query overrides.

        [HttpGet("DetectItem")]
        [Authorize(Policy = "RequiresElevation")]
        [Produces("application/json")]
        public ActionResult DetectItem([FromQuery] string? manualId, [FromQuery] bool? autoDetect)
        {
            try
            {
                SetNoCacheHeaders();
                var config = BandersnatchChoicePlugin.Instance?.Configuration;
                var explicitId = !string.IsNullOrWhiteSpace(manualId)
                    ? manualId.Trim()
                    : config?.ManualItemId?.Trim();
                var allowAuto = autoDetect ?? config?.AutoDetect ?? true;

                var item = ResolveBandersnatchItem(explicitId, allowAuto, out var source, out var manualNotFound);
                if (item == null)
                {
                    return Ok(new
                    {
                        found          = false,
                        manualNotFound,
                        autoDetectOn   = allowAuto
                    });
                }

                return Ok(new
                {
                    found  = true,
                    itemId = item.Id.ToString("N"),
                    name   = item.Name,
                    source
                });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[BandersnatchChoice] DetectItem error");
                return StatusCode(500, ex.Message);
            }
        }

        // ── POST /BandersnatchChoice/GenerateChapters[?itemId=...] ───────────
        // Writes the Bandersnatch segment map as Jellyfin chapter markers.

        [HttpPost("GenerateChapters")]
        [Authorize(Policy = "RequiresElevation")]
        public ActionResult GenerateChapters([FromQuery] string? itemId)
        {
            try
            {
                SetNoCacheHeaders();
                var config = BandersnatchChoicePlugin.Instance?.Configuration;
                var resolvedId = !string.IsNullOrWhiteSpace(itemId)
                    ? itemId.Trim()
                    : config?.ManualItemId?.Trim();

                var item = ResolveBandersnatchItem(resolvedId, allowAuto: true, out _, out _);

                if (item == null)
                {
                    return NotFound(
                        "Could not find the Bandersnatch interactive cut. " +
                        "Set the Manual Item ID in plugin settings or ensure the video item is in your library.");
                }

                _logger.LogInformation(
                    "[BandersnatchChoice] Generating chapter marks for '{Name}' ({Id})",
                    item.Name, item.Id);

                // Load embedded metadata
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

                _chapterManager.SaveChapters(item.Id, chapters);

                _logger.LogInformation(
                    "[BandersnatchChoice] Saved {Count} chapter marks for '{Name}'.",
                    chapters.Count, item.Name);

                return Ok(new
                {
                    success         = true,
                    itemId          = item.Id.ToString("N"),
                    itemName        = item.Name,
                    chaptersWritten = chapters.Count
                });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "[BandersnatchChoice] GenerateChapters error");
                return StatusCode(500, ex.Message);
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
                && _userManager.GetUserById(qGuid) != null)
            {
                return qGuid;
            }

            return null;
        }

        private BaseItem? ResolveBandersnatchItem(
            string? explicitId,
            bool allowAuto,
            out string source,
            out bool manualNotFound)
        {
            source = "none";
            manualNotFound = false;

            if (!string.IsNullOrWhiteSpace(explicitId))
            {
                if (Guid.TryParse(explicitId, out var guid))
                {
                    var manualItem = _libraryManager.GetItemById(guid);
                    if (manualItem != null)
                    {
                        source = "manual";
                        return manualItem;
                    }
                }

                manualNotFound = true;
                return null;
            }

            if (!allowAuto)
                return null;

            // Search strictly video items (Movie, Episode, Video) — never Folders/Collections/BoxSets
            var videoItems = _libraryManager.GetItemList(new InternalItemsQuery
            {
                Recursive        = true,
                IncludeItemTypes = new[] { BaseItemKind.Movie, BaseItemKind.Episode, BaseItemKind.Video }
            });

            var nameMatches = videoItems
                .Where(i => (i.Name ?? string.Empty).Contains("Bandersnatch", StringComparison.OrdinalIgnoreCase))
                .ToList();

            if (nameMatches.Count == 0)
                return null;

            // Pass 1: closest duration within ±10 min of 5h 12m 14s
            var interactiveCut = nameMatches
                .Where(i => (i.RunTimeTicks ?? 0) > 0)
                .Select(i => new { Item = i, Diff = Math.Abs((i.RunTimeTicks!.Value / 10_000L) - BandersnatchDurationMs) })
                .Where(x => x.Diff <= DurationToleranceMs)
                .OrderBy(x => x.Diff)
                .Select(x => x.Item)
                .FirstOrDefault();

            // Pass 2: fallback to unscanned (RunTimeTicks == 0) or longest Bandersnatch video
            var item = interactiveCut
                ?? nameMatches.FirstOrDefault(i => (i.RunTimeTicks ?? 0) == 0)
                ?? nameMatches.OrderByDescending(i => i.RunTimeTicks ?? 0).FirstOrDefault();

            if (item != null)
                source = "auto";

            return item;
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
                pluginLoaded      = BandersnatchChoicePlugin.Instance != null,
                scriptInjected    = injectedInto != null,
                injectedInto,
                embeddedResources = resourceNames,
                config            = config == null ? null : new
                {
                    config.Enabled,
                    config.LeadInSeconds,
                    config.AutoDetect,
                    config.ManualItemId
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
