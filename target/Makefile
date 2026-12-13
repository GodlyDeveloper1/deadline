# Deadline target build for QNX SDP 8.0 (qcc). Source qnxsdp-env.sh first.
#   make              -> build/x86_64/{armctl,deadline-agent}
#   make ARCH=aarch64le
ARCH    ?= x86_64
ifeq ($(ARCH),x86_64)
VARIANT := gcc_ntox86_64
else
VARIANT := gcc_ntoaarch64le
endif
QCC     ?= qcc
OUT     := build/$(ARCH)
CFLAGS  := -V$(VARIANT) -O2 -g -Wall -Wextra -std=gnu11 -Iinclude
LDFLAGS := -V$(VARIANT)

all: $(OUT)/armctl $(OUT)/deadline-agent

$(OUT):
	mkdir -p $@

$(OUT)/%.o: src/%.c include/dlprobe.h | $(OUT)
	$(QCC) $(CFLAGS) -c $< -o $@

$(OUT)/armctl: $(OUT)/armctl.o $(OUT)/dlprobe.o
	$(QCC) $(LDFLAGS) -o $@ $^ -lm

$(OUT)/deadline-agent: $(OUT)/agent.o $(OUT)/dlprobe.o
	$(QCC) $(LDFLAGS) -o $@ $^ -lsocket

clean:
	rm -rf build

.PHONY: all clean
