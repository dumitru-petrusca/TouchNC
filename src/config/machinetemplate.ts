import {alpha, bandsText, bool, float, group, int, pin, position, select, selectPrefix, SettingAttr, sparse, string} from './settings';
import {PinCap} from './esp32';

// The FluidNC config.yaml keys TouchNC knows ([R81], [B4]): the names, defaults, ranges, enum values and pin
// capabilities of the user's FluidNC branch. FluidNC rejects unknown keys (ConfigAlarm), so a key belongs
// here only if FluidNC reads it; keys this template doesn't know are kept as written ([R83]).

const UINT32_MAX = 4294967295;

// any [5-8][N|E|O][1|1.5|2], as FluidNC's UART mode parser accepts ([R379])
const uartModes = [8, 7, 6, 5].flatMap(bits => ["N", "E", "O"].flatMap(parity => ["1", "1.5", "2"].map(stop => `${bits}${parity}${stop}`)));

const trinamicModes = ["StealthChop", "CoolStep", "StallGuard"];

const stepper = {
  step_pin: pin(PinCap.Output),
  direction_pin: pin(PinCap.Output),
  disable_pin: pin(PinCap.Output),
};

// TrinamicBase::group()
const trinamic = {
  ...stepper,
  r_sense_ohms: float(0, 0, 1),  // 0: the driver's own default
  run_amps: float(0.5, 0.05, 10),
  hold_amps: float(0.5, 0.05, 10),
  microsteps: int(16, 1, 256),
  toff_disable: int(0, 0, 15),
  toff_stealthchop: int(5, 2, 15),
  use_enable: bool(false),
};

// TrinamicSpiDriver::group()
const trinamicSpi = {
  ...trinamic,
  cs_pin: pin(PinCap.Output),
  spi_index: int(-1, -1, 127),
  run_mode: select("StealthChop", trinamicModes),
  homing_mode: select("StealthChop", trinamicModes),
  stallguard: int(0, -64, 63),
  homing_amps: float(0, 0, 10),  // 0: run_amps
  stallguard_debug: bool(false),
  stallguard_seek: sparse(int(0, -64, 63)),  // not set: stallguard
  toff_coolstep: int(3, 2, 15),
  diag0_error: bool(false),
  diag0_otpw: bool(false),
  diag0_int_pushpull: bool(false),
};

// TMC5160ProDriver::group(): raw registers in place of the currents and modes
const trinamicSpiPro = {
  ...stepper,
  cs_pin: pin(PinCap.Output),
  spi_index: int(-1, -1, 127),
  use_enable: bool(false),
  CHOPCONF: int(322994520, 0, UINT32_MAX),
  COOLCONF: int(0, 0, UINT32_MAX),
  THIGH: int(0, 0, UINT32_MAX),
  TCOOLTHRS: int(0, 0, UINT32_MAX),
  GCONF: int(4, 0, UINT32_MAX),
  PWMCONF: int(3289120798, 0, UINT32_MAX),
  IHOLD_IRUN: int(7948, 0, UINT32_MAX),
};

// TrinamicUartDriver::group()
const trinamicUart = {
  addr: int(0, 0, 3),
  cs_pin: pin(PinCap.Output),
  uart_num: int(-1, -1, 2),
  ...trinamic,
};

let motor = {
  limit_neg_pin: pin(PinCap.Input),
  limit_pos_pin: pin(PinCap.Input),
  limit_all_pin: pin(PinCap.Input),
  hard_limits: bool(false),
  pulloff_mm: float(1, 0.1, 100000.0),
  driver: {
    _attributes: SettingAttr.VIRTUAL | SettingAttr.ONE_OF,
    _type: group("this", SettingAttr.VIRTUAL),
    standard_stepper: stepper,
    stepstick: {
      ...stepper,
      ms1_pin: pin(PinCap.Output),
      ms2_pin: pin(PinCap.Output),
      ms3_pin: pin(PinCap.Output),
      reset_pin: pin(PinCap.Output),
    },
    tmc_2130: trinamicSpi,
    tmc_2160: {...trinamicSpi, tpfd: int(4, 0, 15)},
    tmc_2160Pro: trinamicSpiPro,
    tmc_5160: {...trinamicSpi, tpfd: int(4, 0, 15)},
    tmc_5160Pro: trinamicSpiPro,
    tmc_2208: {
      ...trinamicUart,
      run_mode: select("StealthChop", trinamicModes),
      homing_mode: select("StealthChop", trinamicModes),
      stallguard: int(0, -64, 63),
      stallguard_debug: bool(false),
      toff_coolstep: int(3, 2, 15),
    },
    tmc_2209: {
      ...trinamicUart,
      run_mode: select("StealthChop", trinamicModes),
      homing_mode: select("StealthChop", trinamicModes),
      homing_amps: float(0, 0, 10),  // 0: run_amps
      stallguard: int(0, 0, 255),
      stallguard_debug: bool(false),
      toff_coolstep: int(3, 2, 15),
      shared_address_write_only: bool(false),
    },
    rc_servo: {
      output_pin: pin(PinCap.Output | PinCap.PWM),
      pwm_hz: int(50, 50, 200),
      min_pulse_us: int(1000, 500, 2500),
      max_pulse_us: int(2000, 500, 2500),
      timer_ms: int(20, 20, 250),
    },
    solenoid: {
      output_pin: pin(PinCap.Output | PinCap.PWM),
      pwm_hz: int(1000, 1000, 100000),
      off_percent: float(0, 0, 100),
      pull_percent: float(100, 0, 100),
      hold_percent: float(75, 0, 100),
      pull_ms: int(500, 0, 3000),
      direction_invert: bool(false),
      timer_ms: int(50, 20, 250),
    },
    dynamixel2: {
      uart_num: int(-1, -1, 2),
      id: int(255, 0, 255),
      count_min: int(1024, 0, UINT32_MAX),
      count_max: int(3072, 0, UINT32_MAX),
      timer_ms: int(50, 0, 1000000),
    },
    unipolar: {
      phase0_pin: pin(PinCap.Output),
      phase1_pin: pin(PinCap.Output),
      phase2_pin: pin(PinCap.Output),
      phase3_pin: pin(PinCap.Output),
      half_step: bool(true),
    },
    null_motor: {},
  }
}

let axis = {
  steps_per_mm: float(80, 0.001, 100000.0),
  max_rate_mm_per_min: float(1000, 0.001, 250000.0),
  acceleration_mm_per_sec2: float(25, 0.001, 100000.0),
  max_travel_mm: float(1000, 0.1, 10000000.0),
  soft_limits: bool(false),
  idle_disable: bool(true),
  // feed bands (mm/min) the fork's planner keeps out of, e.g. "16.85+-1 190+-10"; not set: none ([R378], [R399], [R400])
  resonance_bands_mm_per_min: sparse(bandsText(string("", 0, 256))),
  homing: {
    cycle: int(0, -1, 6),
    allow_single_axis: bool(true),
    positive_direction: bool(true),
    mpos_mm: float(0, -1e6, 1e6),
    feed_mm_per_min: float(50, 1.0, 100000.0),
    seek_mm_per_min: float(200, 1.0, 100000.0),
    settle_ms: int(250, 0, 1000),
    seek_scaler: float(1.1, 1.0, 100.0),
    feed_scaler: float(1.1, 1.0, 100.0),
  },
  mpg: {
    a_pin: pin(PinCap.Input),
    b_pin: pin(PinCap.Input),
    pulses_per_rev: float(500, 0.001, 1000000),
    gain: float(1, 0.01, 1000),
    reverse: bool(false),
  },
  motor0: motor,
  motor1: motor
}

let i2c = {
  sda_pin: pin(PinCap.GPIO | PinCap.Input | PinCap.Output),
  scl_pin: pin(PinCap.GPIO | PinCap.Output),
  frequency: int(100000, 0, 20000000)
}

let uart = {
  rxd_pin: pin(PinCap.GPIO | PinCap.Input),
  txd_pin: pin(PinCap.GPIO | PinCap.Output),
  rts_pin: pin(PinCap.GPIO | PinCap.Output),
  cts_pin: pin(PinCap.GPIO | PinCap.Input),
  baud: int(115200, 2400, 10000000),
  mode: select("8N1", uartModes),
  passthrough_baud: int(0, 0, 10000000),  // 0: not set
  passthrough_mode: select("8E1", uartModes),
}

let uart_channel = {
  report_interval_ms: int(0, 0, 1e6),
  uart_num: int(0, 0, 2),
  message_level: select("Verbose", ["None", "Error", "Warn", "Info", "Debug", "Verbose"]),
}

// Spindle::group(), split so that each spindle keeps its keys in the order TouchNC writes them
const s0 = {
  disable_with_s0: bool(false),
  s0_with_disable: bool(false),
};

// Spindle::groupDelaySettings(): not on Laser and PlasmaSpindle
const delays = {
  spinup_ms: int(0, 0, 60000),
  spindown_ms: int(0, 0, 60000),
};

const spindleCommon = {
  tool_num: int(0, 0, 99999999),
  speed_map: sparse(string("", 0, 256)),  // not set: the spindle type's own map
  off_on_alarm: bool(false),
  m6_macro: string("", 0, 256),
  atc: group("/atc"),
};

const onOffSpindle = {
  output_pin: pin(PinCap.Output),
  enable_pin: pin(PinCap.Output),
  direction_pin: pin(PinCap.Output),
  ...s0,
  ...delays,
  ...spindleCommon,
};

let vfd = {
  uart_num: int(-1, -1, 2),  // -1: not set
  modbus_id: int(1, 0, 247),
  debug: int(1, 0, 5),
  poll_ms: int(250, 250, 20000),
  retries: int(5, 0, 1000),
  ...delays,
  ...spindleCommon,
  ...s0,
}

// ModbusVFD::group(): every built-in VFD but DanfossVLT2800. Each model sets its own commands, so these are
// written only when the user sets them ([R378]).
let modbusVfd = {
  ...vfd,
  safety_polling: sparse(bool(false)),
  model: sparse(string("", 0, 64)),
  min_RPM: sparse(int(UINT32_MAX, 0, UINT32_MAX)),  // not set: read from the VFD
  max_RPM: sparse(int(UINT32_MAX, 0, UINT32_MAX)),
  cw_cmd: sparse(string("", 0, 256)),
  ccw_cmd: sparse(string("", 0, 256)),
  off_cmd: sparse(string("", 0, 256)),
  set_rpm_cmd: sparse(string("", 0, 256)),
  get_min_rpm_cmd: sparse(string("", 0, 256)),
  get_max_rpm_cmd: sparse(string("", 0, 256)),
  get_rpm_cmd: sparse(string("", 0, 256)),
}

export let machineTemplate = {

  general: {
    _attributes: SettingAttr.VIRTUAL,
    name: string("None", 0, 32),
    board: string("None", 0, 32),
    meta: string("", 0, 32),
  },

  various: {
    _attributes: SettingAttr.VIRTUAL,
    arc_tolerance_mm: float(0.002, 0.001, 1.0),
    junction_deviation_mm: float(0.01, 0.01, 1),
    verbose_errors: bool(true),
    report_inches: bool(false),
    enable_parking_override_control: bool(false),
    use_line_numbers: bool(false),
    planner_blocks: int(16, 10, 120),
  },

  // Hardware

  i2c0: i2c,
  i2c1: i2c,

  uart1: uart,
  uart2: uart,

  uart_channel1: uart_channel,
  uart_channel2: uart_channel,

  spi: {
    miso_pin: pin(PinCap.GPIO | PinCap.Input),
    mosi_pin: pin(PinCap.GPIO | PinCap.Output),
    sck_pin: pin(PinCap.GPIO | PinCap.Output),
  },

  vspi: {
    miso_pin: pin(PinCap.GPIO | PinCap.Input),
    mosi_pin: pin(PinCap.GPIO | PinCap.Output),
    sck_pin: pin(PinCap.GPIO | PinCap.Output),
  },

  w5500: {
    cs_pin: pin(PinCap.GPIO | PinCap.Output),
    interrupt_pin: pin(PinCap.GPIO | PinCap.Input),
    ip: alpha("192.168.2.2"),
    gateway: alpha("192.168.2.1"),
    netmask: alpha("255.255.255.0"),
    // PC to wake (Wake-on-LAN) when FluidNC boots; $WOL sends it on demand. Empty = off.
    // Text, not the IP keypad: a MAC has A-F and ':' or '-' (both accepted by the fork) ([R377])
    wol_mac: string("", 0, 17),
  },

  // FluidNC's own SPI Ethernet (ESP32-S3 builds only), next to the fork's w5500 ([R380])
  ethernet: {
    cs_pin: pin(PinCap.GPIO | PinCap.Output),
    int_pin: pin(PinCap.GPIO | PinCap.Input),
    rst_pin: pin(PinCap.GPIO | PinCap.Output),
    phy_type: select("w5500", ["w5500", "ksz8851", "dm9051"]),
    phy_addr: int(1, 0, 31),
    frequency_hz: int(20000000, 1000000, 80000000),
  },

  i2so: {
    bck_pin: pin(PinCap.GPIO | PinCap.Output),
    data_pin: pin(PinCap.GPIO | PinCap.Output),
    ws_pin: pin(PinCap.GPIO | PinCap.Output),
    min_pulse_us: select("2", ["1", "2", "4"]),
    oe_pin: pin(PinCap.GPIO | PinCap.Output),
  },

  sdcard: {
    cs_pin: pin(PinCap.GPIO | PinCap.Output),
    card_detect_pin: pin(PinCap.GPIO | PinCap.Input),
    frequency_hz: int(8000000, 400000, 20000000),
  },

  // Machine settings

  start: {
    must_home: bool(true),
    deactivate_parking: bool(false),
    check_limits: bool(true),
  },

  parking: {
    enable: bool(false),
    axis: select("Z", ["X", "Y", "Z", "A", "B", "C"]),
    target_mpos_mm: float(-5, -1e6, 1e6),
    rate_mm_per_min: float(800, 0, 1e6),
    pullout_distance_mm: float(5, 0, 3e38),
    pullout_rate_mm_per_min: float(250, 0, 1e6)
  },

  coolant: {
    flood_pin: pin(PinCap.Output),
    mist_pin: pin(PinCap.Output),
    delay_ms: int(0, 0, 10000),
  },

  probe: {
    pin: pin(PinCap.Input),
    toolsetter_pin: pin(PinCap.Input),
    check_mode_start: bool(true),
    hard_stop: bool(false),
    probe_hard_limit: bool(false),
  },

  stepping: {
    // FluidNC takes any value starting with an engine name; its default depends on the board ([R379])
    engine: sparse(selectPrefix("RMT", ["Timed", "RMT", "I2S_STATIC", "I2S_STREAM"])),
    idle_ms: int(255, 0, 10000000),
    pulse_us: int(4, 0, 30),
    dir_delay_us: int(0, 0, 10),
    disable_delay_us: int(0, 0, 1000000),
    segments: int(12, 6, 20),
  },

  kinematics: {
    _attributes: SettingAttr.ONE_OF,
    _type: group("this", SettingAttr.VIRTUAL),

    Cartesian: {},
    midtbot: {},
    CoreXY: {
      x_scaler: float(1, 0.1, 10),
    },
    WallPlotter: {
      left_axis: int(0, -1e6, 1e6),
      left_anchor_x: float(-100, -1e6, 1e6),
      left_anchor_y: float(100, -1e6, 1e6),
      right_axis: int(1, -1e6, 1e6),
      right_anchor_x: float(100, -1e6, 1e6),
      right_anchor_y: float(100, -1e6, 1e6),
      segment_length: float(10, -1e6, 1e6),
    },
    parallel_delta: {
      crank_mm: float(70, 50.0, 500.0),
      base_triangle_mm: float(179.437, 20.0, 500.0),
      linkage_mm: float(133.50, 20.0, 500.0),
      end_effector_triangle_mm: float(86.603, 20.0, 500.0),
      kinematic_segment_len_mm: float(1, 0.05, 20.0),
      use_servos: bool(false),
      up_degrees: float(-30, -90, 0),
    },
  },

  axes: {
    shared_stepper_disable_pin: pin(PinCap.Output),
    shared_stepper_reset_pin: pin(PinCap.Output),
    homing_runs: int(2, 1, 5),
    x: axis,
    y: axis,
    z: axis,
    a: axis,
    b: axis,
    c: axis,
  },

  macros: {
    startup_line0: string("", 0, 256),
    startup_line1: string("", 0, 256),
    Macro0: string("", 0, 256),
    Macro1: string("", 0, 256),
    Macro2: string("", 0, 256),
    Macro3: string("", 0, 256),
    after_homing: string("", 0, 256),
    after_reset: string("", 0, 256),
    after_unlock: string("", 0, 256),
  },

  // Input / Output

  control: {
    safety_door_pin: pin(PinCap.Input),
    reset_pin: pin(PinCap.Input),
    feed_hold_pin: pin(PinCap.Input),
    cycle_start_pin: pin(PinCap.Input),
    macro0_pin: pin(PinCap.Input),
    macro1_pin: pin(PinCap.Input),
    macro2_pin: pin(PinCap.Input),
    macro3_pin: pin(PinCap.Input),
    fault_pin: pin(PinCap.Input),
    estop_pin: pin(PinCap.Input),
    homing_button_pin: pin(PinCap.Input),
    single_block_pin: pin(PinCap.Input),
  },

  status_outputs: {
    report_interval_ms: int(500, 100, 5000),
    idle_pin: pin(PinCap.Output),
    run_pin: pin(PinCap.Output),
    hold_pin: pin(PinCap.Output),
    alarm_pin: pin(PinCap.Output),
    door_pin: pin(PinCap.Output),
  },

  user_outputs: {
    analog0_pin: pin(PinCap.Output),
    analog1_pin: pin(PinCap.Output),
    analog2_pin: pin(PinCap.Output),
    analog3_pin: pin(PinCap.Output),
    analog0_hz: int(5000, 1, 20000000),
    analog1_hz: int(5000, 1, 20000000),
    analog2_hz: int(5000, 1, 20000000),
    analog3_hz: int(5000, 1, 20000000),
    digital0_pin: pin(PinCap.Output),
    digital1_pin: pin(PinCap.Output),
    digital2_pin: pin(PinCap.Output),
    digital3_pin: pin(PinCap.Output),
    digital4_pin: pin(PinCap.Output),
    digital5_pin: pin(PinCap.Output),
    digital6_pin: pin(PinCap.Output),
    digital7_pin: pin(PinCap.Output),
  },

  user_inputs: {
    analog0_pin: pin(PinCap.Input),
    analog1_pin: pin(PinCap.Input),
    analog2_pin: pin(PinCap.Input),
    analog3_pin: pin(PinCap.Input),
    digital0_pin: pin(PinCap.Input),
    digital1_pin: pin(PinCap.Input),
    digital2_pin: pin(PinCap.Input),
    digital3_pin: pin(PinCap.Input),
    digital4_pin: pin(PinCap.Input),
    digital5_pin: pin(PinCap.Input),
    digital6_pin: pin(PinCap.Input),
    digital7_pin: pin(PinCap.Input),
  },

  // Lathe

  synchro: {
    index_pin: pin(PinCap.GPIO | PinCap.Input),
  },

  spindle: {
    _attributes: SettingAttr.VIRTUAL | SettingAttr.ONE_OF,
    _type: group("this", SettingAttr.VIRTUAL),

    NoSpindle: {},
    DAC: {...onOffSpindle, output_pin: pin(PinCap.DAC)},

    H100: modbusVfd,
    Huanyang: modbusVfd,
    YL620: modbusVfd,
    SiemensV20: modbusVfd,
    NowForever: modbusVfd,
    H2A: modbusVfd,
    DanfossVLT2800: vfd,
    ModbusVFD: modbusVfd,
    DeltaMS300: modbusVfd,
    FolinnBD600: modbusVfd,
    MollomG70: modbusVfd,

    PWM: {
      pwm_hz: int(5000, 1, 20000000),
      direction_pin: pin(PinCap.Output),
      output_pin: pin(PinCap.Output | PinCap.PWM),
      enable_pin: pin(PinCap.Output),
      ...s0,
      ...delays,
      ...spindleCommon,
    },

    BESC: {
      pwm_hz: int(5000, 1, 20000000),
      direction_pin: pin(PinCap.Output),
      output_pin: pin(PinCap.Output | PinCap.PWM),
      enable_pin: pin(PinCap.Output),
      ...s0,
      ...delays,
      ...spindleCommon,
      min_pulse_us: int(900, 500, 3000),
      max_pulse_us: int(2200, 500, 3000),
    },

    Laser: {
      pwm_hz: int(5000, 1000, 100000),
      output_pin: pin(PinCap.Output | PinCap.PWM),
      enable_pin: pin(PinCap.Output),
      ...s0,
      ...spindleCommon,
    },

    "10V": {
      forward_pin: pin(PinCap.Output),
      reverse_pin: pin(PinCap.Output),
      pwm_hz: int(5000, 1, 20000000),
      direction_pin: pin(PinCap.Output),
      output_pin: pin(PinCap.Output | PinCap.PWM),
      enable_pin: pin(PinCap.Output),
      ...s0,
      ...delays,
      ...spindleCommon,
    },

    HBridge: {
      pwm_hz: int(5000, 1, 20000000),
      output_cw_pin: pin(PinCap.Output),
      output_ccw_pin: pin(PinCap.Output),
      enable_pin: pin(PinCap.Output),
      ...s0,
      ...delays,
      ...spindleCommon,
    },

    OnOff: onOffSpindle,
    Relay: onOffSpindle,

    PlasmaSpindle: {
      enable_pin: pin(PinCap.Output),
      arc_ok_pin: pin(PinCap.Input),
      arc_wait_ms: int(1000, 0, 3000),
      ...s0,
      ...spindleCommon,
    },
  },

  atc: {
    _attributes: SettingAttr.VIRTUAL | SettingAttr.ONE_OF | SettingAttr.HIDDEN,
    atc_manual: {
      safe_z_mpos_mm: float(50, -100000, 100000),
      probe_seek_rate_mm_per_min: float(200, 1, 10000),
      probe_feed_rate_mm_per_min: float(80, 1, 10000),
      change_mpos_mm: position(-1e6, 1e6),
      ets_mpos_mm: position(-1e6, 1e6),
      ets_rapid_z_mpos_mm: float(0, -1e6, 1e6),
    },
    atc_tool_table: {},
  }
}
