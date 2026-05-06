# XRay Viewer

Version: `1.0.7`

XRay Viewer is a Thymer plugin to inspect record structure and duplicate record content safely. It is built for debugging complex line-item payloads (including link buttons) and for creating full record copies with backreferences.

## Features

### 1) XRay structure panel

Open the current record in a custom panel and inspect line-item hierarchy with previews.

- Tree rendering of line items and nested children
- Link/backreference awareness
- Clickable backlinks to navigate to source records
- Improved link display resolution for `link`, `linkobj`, `ref`, `mention`, and `linkbtn`

### 2) Hide technical nodes by default

Technical line types are hidden by default to reduce noise:

- `document`
- `app`
- `gplugin`

Use the panel toggle to show them when needed:

- **Show technical nodes (document / app / gplugin)**

When shown, technical rows include subtle visual badges and styling.

### 3) Advanced link target resolution

The plugin attempts to resolve link targets across multiple target classes:

- Record targets (`getRecord`, workspace records, collection scans, search fallback)
- View targets (collection `views` config and sidebar action GUIDs)
- Plugin/collection GUID targets (`getPluginByGuid`)

This significantly improves display of button-style links where payloads vary by shape.

### 4) Unresolved link diagnostics (debug)

For unresolved `linkbtn` cases, the plugin emits deduplicated console warnings with:

- candidate target IDs
- candidate view IDs
- object key paths observed in payload

This helps quickly add support for new payload variants.

### 5) Record copy command

Copy active record structure into a new record in the active collection:

- preserves body hierarchy
- copies supported properties
- rewrites link targets where needed
- appends backreferences section

## Commands / Entry points

- Sidebar item: **XRay View**
- Command palette: **XRay Viewer: Show record elements**
- Command palette: **XRay Viewer: Copy record elements**

## Recent fixes and enhancements included in 1.0.7

- Unified link display resolver pipeline for structure previews
- GUID candidate extraction with priority ordering and nested payload traversal
- Better handling for object-shaped segment text (prevents `[object Object]` outputs)
- Cross-collection resolution improvements:
  - collection hint support
  - per-collection direct lookup when available
  - search fallback
- View label resolution for collection-view links (`Board`, `Journal`, `Table`, etc.)
- Technical-node filtering with runtime toggle
- Token filtering to avoid showing style values like `link-buttons` / `link-icons` as labels

## Requirements

- Thymer with plugin support
- Open record for structure view
- Active collection for copy operation

## Installation

Install via Thymer plugin management with:

- `plugin.js`
- `plugin.json`