import React, { useEffect } from 'react'
import { Box, Text } from '@chakra-ui/react'

/** 图片查看遮罩：点击空白或按 Esc 关闭 */
export default function ImageLightbox({ image, onClose }) {
  useEffect(() => {
    if (!image) return undefined
    const onKey = (e) => { if (e.key === 'Escape') onClose?.() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [image, onClose])

  if (!image) return null

  return (
    <Box
      position="fixed"
      inset={0}
      zIndex={300}
      bg="rgba(10, 24, 17, 0.78)"
      display="flex"
      alignItems="center"
      justifyContent="center"
      p={6}
      onClick={onClose}
    >
      <Box
        position="absolute"
        top={3}
        right={4}
        as="button"
        type="button"
        onClick={onClose}
        aria-label="关闭大图"
        color="#eaf4ee"
        fontSize="18px"
        lineHeight="28px"
        w="28px"
        h="28px"
        borderRadius="full"
        cursor="pointer"
        _hover={{ bg: 'rgba(234, 244, 238, 0.14)' }}
      >
        ✕
      </Box>
      <Box
        display="flex"
        flexDirection="column"
        alignItems="center"
        gap={2}
        onClick={(e) => e.stopPropagation()}
      >
        <Box
          as="img"
          src={image.url}
          alt={image.name || '图片'}
          maxW="90vw"
          maxH="80vh"
          objectFit="contain"
          borderRadius="8px"
          bg="#0b1812"
        />
        {image.name && (
          <Text fontSize="12px" color="#d6e7db">{image.name}</Text>
        )}
      </Box>
    </Box>
  )
}
