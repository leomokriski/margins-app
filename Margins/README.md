# Margins for Edge

### TEST 


## Update an existing installation

Close your open Margins reader so its latest edits are saved. Extract this package and serve its contents at your **existing Margins address**, using the same Edge profile. If you normally run the supplied local server on port 8765, run this in the extracted folder:

    python -m http.server 8765 --bind 127.0.0.1

Reopen your usual Margins address in Edge. Allow the service worker to finish updating, then close and reopen the app. Keep the original hostname, port and protocol. A new address or browser profile has a separate shelf.

## Where your library lives

Margins stores PDFs, document metadata, searchable text, and strokes in the IndexedDB database named **margins** for the app's origin. Settings use localStorage. In Edge, open DevTools → Application → IndexedDB → margins to inspect the database. For the exact Windows profile directory, open edge://version and read **Profile path**. Clearing this site's browser data removes the shelf. Exported PDFs are portable copies with flattened ink.

## Reader controls

- Open a book to its contents and fitted page. The percentage toggles between fitting the whole page and fitting its width.
- Tap the selected pen or highlighter to open its palette. Right-click a colour to replace that swatch. The slider has three snap points.
- Open Library → Settings to choose your nibs and toggle shape snapping and margin gestures.
- Hold the tip still for a moment at the end of a straight line, rectangle or ellipse to snap it. The Slim Pen barrel button selects ink and its end erases.
- Use Add Margin or keep swiping past the end of a row until the plus ring fills. Two-page view opens as facing textbook pages. Use a page’s Margins tab to open its sheets, then scroll vertically in the right pane. Continue beyond the end to create a sheet. The center close button returns to the book spread. Facing pages zoom together. With a Margin open, zoom controls affect the pane you last used.
- For an exercise, choose Clip to Margin in the toolbar, then drag a rectangle over the original page. Navigate to a Margin and tap with the pen to place the clip. You can also use Paste clip in its page menu or press Ctrl+V.
- In Contents → Edit, drag the three-line handle or focus it and use the up/down keys. Removing a heading promotes its subheadings.
- Each book shows its last reading position. Choose Download PDF for an annotated copy.
- Export includes your contents and bookmarks. Choose whether to insert margin sheets after their source pages.

Run make-sw.py after editing app files to refresh the offline cache.

In focus mode the pen palette expands under its nib and stays there while you write. Tap the nib again to collapse it.

Built-in PDF contents become editable headings on first open. Highlighter strokes can be drawn with mouse or pen. The near-horizontal preview is the stroke that is saved.

Shelves arranges books in horizontal rows. Scroll down for a fresh divider. Click a divider to name it, or drop a PDF into an unnamed row. Use a book’s menu to choose a shelf, add an image or single-page PDF cover, or download the annotated PDF with Margins. Settings opens from the Library or reader.

Three optional app-icon designs are included under icons/alternatives. Preview the designs in icon-options.png. To use one with your installation, copy its two PNGs over the matching files under icons, then run make-sw.py before serving the app.

## Library and reader update

Use the bookshelf switcher in Library to move between collections. Drag a PDF onto a shelf or use its menu to move it between bookshelves. Library Settings includes a full editable backup, restore, and Recently Deleted. Restoring a backup replaces the current library after confirmation.

Click a bookmark flag on a preview to mark it for removal. Click it again to keep it before leaving Bookmarks. Type a title under the thumbnail. Drag the sidebar edge or the PDF/Margin divider to adjust the reading area. The arrow beside Add Margin returns to the source page.

The highlighter palette includes a Text switch. In text mode a second pass toggles the overlapping text off. In ink mode a reverse movement can retract the current line. Across-line continuation and timestamp-based pen smoothing can be enabled in Settings. The eraser offers stroke and point modes. Drag preset colors onto the shortcut swatches, or tap a preset and then the shortcut. Drag the fullscreen toolbar by its three-line handle to dock it to any edge.

The optional walnut-brown Stacks icons are in `icons/alternatives/stacks-walnut`.
