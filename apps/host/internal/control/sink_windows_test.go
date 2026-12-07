package control

import (
	"testing"
	"unsafe"
)

// These tests validate packing and monitor selection without generating input.
func TestWindowsNativeInputLayout(t *testing.T) {
	inputSize, unionOffset := uintptr(40), uintptr(8)
	if unsafe.Sizeof(uintptr(0)) == 4 {
		inputSize, unionOffset = 28, 4
	}
	if unsafe.Sizeof(winInput{}) != inputSize || unsafe.Offsetof(winInput{}.data) != unionOffset ||
		unsafe.Sizeof(nativeDisplayMode{}) != 220 || unsafe.Sizeof(nativeMonitorInfo{}) != 104 {
		t.Fatal("native Windows types do not match the expected ABI")
	}
	event := keyboardEvent(0xE01D, false)
	payload := *(*keyboardInput)(unsafe.Pointer(&event.data))
	if event.kind != 1 || payload.scan != 0x1D || payload.vk != 0 || payload.flags != keyUp|keyExtended|keyScan {
		t.Fatal("extended key-up did not marshal as a scan-code release")
	}
}

func TestWindowsCaptureMustMatchOneUnambiguousMonitor(t *testing.T) {
	left := pixelBounds{-1920, 0, 0, 1080}
	right := pixelBounds{0, -100, 2560, 1380}
	layout := displaySnapshot{monitors: map[[32]uint16]displayMonitor{
		{1}: {bounds: left},
		{2}: {bounds: right},
	}}
	if !layout.oneMonitor(left) || !layout.oneMonitor(right) {
		t.Fatal("exact physical monitor rejected")
	}
	if layout.oneMonitor(pixelBounds{-1920, 0, 2560, 1080}) || layout.oneMonitor(pixelBounds{1, 0, 2560, 1380}) {
		t.Fatal("accepted a crop or capture spanning displays")
	}
	layout.monitors[[32]uint16{3}] = displayMonitor{bounds: left}
	if layout.oneMonitor(left) {
		t.Fatal("accepted ambiguous mirrored displays")
	}
}
