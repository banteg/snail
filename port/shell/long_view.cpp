// Preview fixed geometry without advancing either profile's active track
// window. No list links, spawns, animation updates or random draws.
#include <stdint.h>

#include "d3d8_device.h"
#include "game_root.h"
#include "long_view.h"
#include "object_render_types.h"
#include "render_backend.h"
#include "sub_loc_tile_ids.h"
#include "track_attachment_types.h"

bool g_port_long_view = false;
bool g_long_view_world = false;

namespace {
bool drawing_track = false;
constexpr float kNear = 0.3f, kFar = 52.0f;  // render_camera
constexpr float kExtendedFar = 78.0f;
constexpr int kRowsPerCache = 24;

template <typename T>
bool contains(const T& array, const void* body)
{
    return (uintptr_t)body - (uintptr_t)&array < sizeof(array);
}
}  // namespace

bool long_view_active()
{
    if (!g_port_long_view || g_game->players[0].frontend_state != 11)
        return false;
    int state = g_game->subgame.subgame_state;
    return state >= 2 && state <= 4;
}

void begin_long_view()
{
    g_long_view_world = true;
    drawing_track = true;
    draw_track_preview();
    drawing_track = false;
}

void long_view_body(const void* body)
{
    // Keep the same fog when the game takes over a previewed mesh. All
    // three arrays embed their bodies, whereas spawned actors live elsewhere.
    const auto& game = g_game->subgame;
    drawing_track = contains(game.segment_cache.slots, body)
        || contains(game.runtime_cells, body) || contains(game.runtime_rows, body);
}

void end_long_view()
{
    drawing_track = false;
    g_long_view_world = false;
}

void extend_view(RenderVertex* vertices, int count, bool fog)
{
    // Scale clip z uniformly, including the offset toon projection. Changing
    // each projection's far plane independently upsets outline depth tests.
    constexpr float scale = (kFar - kNear) * kExtendedFar / (kFar * (kExtendedFar - kNear));
    for (int i = 0; i < count; ++i) {
        RenderVertex& v = vertices[i];
        v.z *= scale;
        // At depth 40 the original 30..50 fog leaves half the colour.
        if (drawing_track && fog && v.w > 40.0f)
            v.fog = 0.5f * (75.0f - v.w) / 35.0f;
    }
}

void submit_distant_track()
{
    const auto& game = g_game->subgame;
    const auto& cache = game.segment_cache;
    const float limit = game.player.transform.position.z + 46.0f + (kExtendedFar - kFar);
    TransformMatrix world;
    world.Identity();
    tColour white;
    white.White();  // Full alpha keeps render_object out of the shared vertex tint path.

    // Baked floor, slide, warning and ramp meshes are already in world
    // coordinates. The fringe has its own update and fade.
    for (int row = cache.next_cache_row_index; row < TRACK_RENDER_CACHE_ROW_COUNT
         && row * kRowsPerCache < game.runtime_row_count && row * kRowsPerCache < limit; ++row) {
        for (int family = 0; family < TRACK_RENDER_CACHE_FRINGE; ++family) {
            const auto& slot = cache.slots[row][family];
            if ((slot.list_flags & BOD_FLAG_LINKED) || !slot.object
                || slot.object->flags != OBJECT_FLAG_RENDER_BUFFERS_READY)
                continue;
            render_object(slot.object, &world, slot.render_arg_1c, slot.render_arg_20, &white, 0);
        }
    }

    // Pillars and path entries are separate from the baked meshes. Mirror
    // the path texture offset locally until the normal scan reaches the cell.
    for (int row = game.runtime_row_scan_end; row < game.runtime_row_count && row < limit; ++row) {
        if (row < 0)
            continue;
        for (const auto& cell : game.runtime_cells[row]) {
            if ((cell.list_flags & BOD_FLAG_LINKED) || !(cell.lane_and_flags & SUBLOC_FLAG_UNCACHED_BODY))
                continue;
            Object* object = cell.object;
            if (!object || (object->flags & (OBJECT_FLAG_DYNAMIC_VERTICES | OBJECT_FLAG_HAS_ANIMATION
                                             | OBJECT_FLAG_DISTORT_ENABLED)))
                continue;
            world.position = cell.position;
            bool path = cell.tile_id == SUBLOC_TILE_PATH_ENTRY_LOWERCASE
                || cell.tile_id == SUBLOC_TILE_PATH_ENTRY_UPPERCASE;
            float v = path ? (row % SUBGAME_TRACK_LANE_COUNT) * 0.125f : cell.render_arg_20;
            render_object(object, &world, cell.render_arg_1c, v, &white, 0);
        }
    }
}
