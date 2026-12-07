package control

// pixelBounds uses physical, half-open Windows virtual-screen coordinates.
type pixelBounds struct{ left, top, right, bottom int32 }

func boundsFromGeometry(x, y, w, h int) (pixelBounds, bool) {
	const minCoord, maxCoord = -1 << 31, 1<<31 - 1
	if w <= 0 || h <= 0 || w > 65536 || h > 65536 || x < minCoord || y < minCoord ||
		x > maxCoord || y > maxCoord || int64(x)+int64(w) > maxCoord || int64(y)+int64(h) > maxCoord {
		return pixelBounds{}, false
	}
	return pixelBounds{int32(x), int32(y), int32(x) + int32(w), int32(y) + int32(h)}, true
}

func (b pixelBounds) contains(x, y int32) bool {
	return x >= b.left && x < b.right && y >= b.top && y < b.bottom
}

func (b pixelBounds) size() (int64, int64) {
	return int64(b.right) - int64(b.left), int64(b.bottom) - int64(b.top)
}

func (b pixelBounds) point(x, y float64) (int32, int32, bool) {
	w, h := b.size()
	if !normalized(x) || !normalized(y) || w <= 0 || h <= 0 {
		return 0, 0, false
	}
	return b.left + int32(min(int64(x*float64(w)), w-1)), b.top + int32(min(int64(y*float64(h)), h-1)), true
}

func (b pixelBounds) absolute(x, y int32) (int32, int32, bool) {
	w, h := b.size()
	if !b.contains(x, y) || w > 65536 || h > 65536 {
		return 0, 0, false
	}
	// Target the center of the physical pixel's span in SendInput's 16-bit
	// range. Computing against the virtual bounds is essential on a multi-monitor
	// desktop; using the selected monitor's size alone could hit another screen.
	return int32(((int64(x)-int64(b.left))*65536 + 32768) / w),
		int32(((int64(y)-int64(b.top))*65536 + 32768) / h), true
}
