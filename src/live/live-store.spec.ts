import { addr } from '../../test/fixtures/chain';
import { packBalances, unpackBalances } from './live-store';

describe('packBalances', () => {
  it('packs natives and token balances and reads them back', () => {
    const natives = [addr('alice'), addr('bob')];
    const tokenBalances = [
      { address: addr('alice'), token: addr('token') },
      { address: addr('carol'), token: addr('other') },
    ];

    const packed = packBalances(natives, tokenBalances);

    expect(Buffer.from(packed, 'base64')).toHaveLength(4 + 6 * 20);
    expect(unpackBalances(packed)).toEqual({ natives, tokenBalances });
  });

  it('packs a block that touched nothing', () => {
    expect(unpackBalances(packBalances([], []))).toEqual({
      natives: [],
      tokenBalances: [],
    });
  });
});
