// Package capture streams the Windows primary display as VP8 frames.
package capture

// Display describes a display rectangle in physical desktop pixels.
type Display struct {
	X, Y          int
	Width, Height int
}

func encodedSize(display Display) (width, height int) {
	const maxWidth, maxHeight = 1920, 1080
	width, height = display.Width, display.Height
	if width > maxWidth || height > maxHeight {
		if width*maxHeight >= height*maxWidth {
			width, height = maxWidth, height*maxWidth/width
		} else {
			width, height = width*maxHeight/height, maxHeight
		}
	}
	// YUV 4:2:0 needs even dimensions.
	return max(2, width &^ 1), max(2, height &^ 1)
}
