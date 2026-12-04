// The tokens whose balance every new address gets in its first snapshot, by
// chain id. A chain without a list gets the native balance only.
export const LISTED_TOKENS: Readonly<Record<number, readonly string[]>> = {
  1: [
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', // WETH
    '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
    '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', // WBTC
    '0x514910771af9ca656af840dff83e8264ecf986ca', // LINK
    '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984', // UNI
    '0xae7ab96520de3a18e5e111b5eaab095312d7fe84', // stETH
    '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0', // wstETH
    '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce', // SHIB
  ],
};
