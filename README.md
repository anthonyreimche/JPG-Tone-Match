# JPG Tone Match

Match the decoded RAW to your camera's JPG preview.

A Safelight **display transform** that auto-derives a per-photo colour correction
by comparing each photo's embedded camera JPG to the live RAW render, then applies
it so the decoded RAW takes on the camera's look.

## Why

Safelight's libraw decode is colorimetrically close to the camera (it applies a
camera→sRGB matrix), but it lacks the manufacturer's *look* — the camera-specific
tone curve and hue-dependent rendering that the in-camera JPG (and camera-matching
profiles) apply. That look is exactly the difference you see
between the neutral RAW and the JPG. This extension reconstructs it automatically,
straight from the JPG already embedded in your RAW file. No profile files, no
manual tuning.

## Using it

Turn it on for a photo by choosing **"JPG Tone Match"** from the display transform menu
in Develop's bottom bar, or make it that photo's fallback by setting it as the
default under **Preferences ▸ Rendering ▸ Default display transform** (followed by
any photo without its own pick). Open a RAW photo that uses it in Develop — the
match is computed from its embedded JPG and applied automatically, everywhere
that photo renders (Develop, Loupe, thumbnails, exports). The thumbnail drawn as
you pick the transform waits for the match, for up to 20 seconds; a fit that
takes longer (Safelight busy building its develop programs, say) shows in
Develop once it lands.

When a photo has nothing to match (no camera JPG Safelight can read, or an
original file it can't open), a notice in Safelight's notice bar says so, once a
session, and goes by itself. By default only photos whose own Display transform
is JPG Tone Match are told; photos that just follow the Preferences default draw
without a match quietly. **Nothing-to-match notice** in the extension's
Preferences section can widen that to those photos too, or turn it off, and
**Keep the notice up** keeps it until you dismiss it.

Adjust **Match intensity** in **Preferences ▸ Extensions ▸ JPG Tone Match** (0% = neutral
RAW, 100% = full match). Develop and exports follow it at once; thumbnails already
drawn keep theirs until the photo is next edited. The same section has **Always
recompute** to ignore the saved fit and re-derive on every open.

To turn it off, pick a different Display transform from Develop's bottom bar (e.g.
Built-in) or remove it from your Preferences default.

## How it works

1. It takes the camera JPG Safelight finds in the RAW file (the largest embedded
   JPG that decodes) and orients it upright.
2. It captures the live RAW render (in display-encoded sRGB — the same space the
   JPG lives in) with its own lookup forced to a no-op, so the capture is clean.
   It waits until Develop has drawn the photo's own image, so a photo opened
   straight after another is never fitted against the one before.
3. It lines the JPG up with the render. A camera that corrects its lens in the
   JPG frames it differently from the RAW, so the JPG is scaled, unbent (barrel
   or pincushion) and shifted until the two line up best; the parts of the
   render the JPG doesn't reach are left out.
4. It fits a **17³ 3D colour LUT** that maps the RAW render → the JPG. The fit is
   regularized toward identity, so colours that don't appear in the image pass
   through untouched (no invented shifts), and lightly smoothed to tame single-
   image noise. Pixels far off the frame's own tone curve (a RAW pixel near
   black paired with bright sky in the JPG, which no camera curve makes) are
   set aside first. It then runs twice: pixels the first pass can't explain
   (usually a pixel paired with the wrong side of an edge) count for less in the
   second.
   Each channel is then kept non-decreasing along its own axis, so a brighter
   input never comes out darker.
5. The LUT is applied on the GPU as the last look stage (`effects` phase), after
   the display transform and core tone adjustments — a single trilinear lookup.
   Match intensity is baked into the LUT (the fitted LUT is blended toward
   identity), so changing it never needs a re-fit.

The fitted LUT is saved per photo, so reopening is instant (no recompute) and the
match survives across sessions.

### Implementation note

A Safelight display-transform *pipeline* maps scene-linear → display and can't
carry a per-photo texture, so the actual lookup runs in a GPU **processing stage**
that belongs to the transform: Safelight draws it only for photos whose Display
transform is "JPG Tone Match", in Develop, thumbnails and exports alike. Picking
the transform for a photo is that photo's on/off switch; the stage is the engine.
It needs Safelight 3.2.8.

## Known limitations

- Each photo is drawn with its own fit, in Develop, thumbnails and exports. A photo
  is fitted when it is opened in Develop with JPG Tone Match picked; until then its
  thumbnail and export show it without a match. Photos that don't use JPG Tone
  Match are never touched.
- The fit pairs the JPG and the RAW render by position, once they are lined up.
  It's most accurate on an uncropped frame: the JPG is always the whole frame, and
  a heavy crop (or a changed aspect ratio) lines up only roughly. Toggle **Always
  recompute** (or reopen) after a big crop.
- Some cameras correct lens distortion and vignetting in their JPG (Panasonic RW2
  and Sony ARW, for two). The fit lines up distortion that grows evenly from the
  centre; lens correction that isn't radial (off-centre, or wavy "moustache"
  distortion) lines up only roughly, and pixels near hard edges then pair up
  wrongly. The fit gives those pixels less weight and never lets a brighter colour
  come out darker, but such a frame can match less closely than an aligned one.
- With a fisheye lens the RAW render's corners are near-black where the corrected
  JPG shows the scene. The fit sets those pairs aside, so they don't lighten the
  shadows.
- The fit works from a small copy of the frame (192 pixels on the long edge), so
  fine dark detail, such as a bird's back a few pixels wide, takes the camera's
  tone curve but not the JPG's extra local contrast.
- A thumbnail keeps the Match intensity (and the fit) it was drawn with: after
  changing the intensity, an Always recompute refit, or a fit that took longer
  than 20 seconds, a photo's thumbnail shows the new match only once that photo
  is next edited.
- Some RAW formats hold a camera JPG Safelight can't read (Canon CR3, for one).
  Those photos draw without a match (and say so, as above).
- Mirrored EXIF orientations (2/4/5/7) are approximated as unmirrored, matching
  Safelight core.

## Languages

From 1.4.0, on Safelight 3.2.11 or newer, the Display transform's name,
Preferences ▸ JPG Tone Match and the nothing-to-match notices follow Safelight's
language: English, French, German, Simplified Chinese and Traditional Chinese.
The translations are in `locales/`, keyed by the English text.

## Install

No-build, single-file extension. Install from the in-app Extensions store (tag the
repo `safelight-extension`), or point a local install at this repo — `main` is
`index.js`, committed as-is.

## License

GPL-3.0. Safelight — founded and principally authored by Anthony Reimche.
