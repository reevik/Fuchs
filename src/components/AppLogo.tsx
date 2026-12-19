/**
 * The Fuchs logo inside the app: the white fox on a tile in the theme's
 * accent colour (darkened on light accents, so the fox stands out), so it
 * follows the theme. (The Dock icon is the fixed one in
 * src-tauri/icons.) The tile is CSS, the fox a transparent image.
 */
export default function AppLogo({ size, alt = "" }: { size: number; alt?: string }) {
  return (
    <div
      role={alt ? "img" : undefined}
      aria-label={alt || undefined}
      aria-hidden={alt ? undefined : true}
      className="relative mx-auto overflow-hidden"
      style={{
        width: size,
        height: size,
        // Apple's tile shape is a rounded square of about this radius.
        borderRadius: "23%",
        background:
          "linear-gradient(160deg, color-mix(in srgb, var(--logo-tile, var(--accent)) 85%, white) 0%, var(--logo-tile, var(--accent)) 50%, color-mix(in srgb, var(--logo-tile, var(--accent)) 82%, black) 100%)",
        boxShadow: "0 1px 2px rgb(0 0 0 / 0.12), 0 6px 16px -6px rgb(0 0 0 / 0.25)",
      }}
    >
      <img
        src="/app-fox.png"
        alt=""
        draggable={false}
        className="absolute inset-0 h-full w-full"
        style={{ filter: "drop-shadow(0 2px 3px rgb(0 0 0 / 0.18))" }}
      />
    </div>
  );
}
