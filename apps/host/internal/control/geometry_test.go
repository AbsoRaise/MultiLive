package control

import "testing"

func TestCaptureBoundsAndNormalizedVirtualCoordinates(t *testing.T) {
	capture, ok := boundsFromGeometry(-1920, 100, 1920, 1080)
	if !ok {
		t.Fatal("valid monitor with negative origin rejected")
	}
	virtual := pixelBounds{-1920, -200, 2560, 1440}
	for _, v := range []struct {
		x, y   float64
		px, py int
	}{
		{0, 0, -1920, 100}, {0.5, 0.5, -960, 640}, {1, 1, -1, 1179}, {0.99999, 0.99999, -1, 1179},
	} {
		x, y, ok := capture.point(v.x, v.y)
		if !ok || int(x) != v.px || int(y) != v.py {
			t.Fatalf("wrong physical pixel: (%d, %d), want (%d, %d)", x, y, v.px, v.py)
		}
		ax, ay, ok := virtual.absolute(x, y)
		if !ok || int(ax)*4480/65536-1920 != v.px || int(ay)*1640/65536-200 != v.py {
			t.Fatalf("virtual remapping escaped the source pixel: (%d, %d)", ax, ay)
		}
	}
	if _, _, ok := virtual.absolute(2560, 1440); ok {
		t.Fatal("accepted point beyond the last virtual pixel")
	}
	if _, _, ok := capture.point(0.5, 1.01); ok {
		t.Fatal("accepted invalid relative coordinates")
	}
	for _, b := range [][4]int{{0, 0, 0, 5}, {0, 0, 65537, 5}, {2147483647, 0, 1, 5}, {0, 0, -1, 5}} {
		if _, ok := boundsFromGeometry(b[0], b[1], b[2], b[3]); ok {
			t.Fatalf("accepted invalid geometry: %v", b)
		}
	}
}
