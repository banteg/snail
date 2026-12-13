#ifndef SNAIL_PORT_LONG_VIEW_H
#define SNAIL_PORT_LONG_VIEW_H

struct RenderVertex;

extern bool g_port_long_view;
bool long_view_active();

// Player camera only, including its post-sprite replay (patch 40).
void begin_long_view();
void long_view_body(const void* body);
void end_long_view();

extern bool g_long_view_world;
void extend_view(RenderVertex* vertices, int count, bool fog);
void submit_distant_track();

#endif
